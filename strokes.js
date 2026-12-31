// Tracce — plugin per Fontra
//
// Dà uno spessore ai tracciati, come in Illustrator e in Glyphs: disegni una
// linea, le dai uno spessore e la linea resta modificabile. Si scelgono:
// - lo spessore delle aste verticali e, se serve, uno diverso per le orizzontali;
// - da che parte cresce: al centro, a sinistra o a destra della linea (interno
//   o esterno nei tracciati chiusi);
// - la forma delle estremità e degli angoli.
//
// Lo spessore è salvato nei nodi del tracciato (attributo STROKE_KEY), quindi
// segue il contorno quando lo copi, lo tagli o lo unisci. Ogni master ha il suo;
// nelle posizioni intermedie si interpola.
//
// Nel font esportato le tracce non esistono: prima dell'export si trasformano
// in contorni, con gli stessi punti in tutti i master (dalla panoramica, su una
// copia del font: File → Espandi le tracce del font…).

const STROKE_KEY = "fontra.plugin.stroke";
const EDITOR_KEY = "__strokesPlugin";
const OVERVIEW_KEY = "__strokesOverview";
const OVERVIEW_POLL_MS = 1500;
const META = "strokesPlugin";
const GLYPHS_PER_CHUNK = 40;
const LAYER_OUTLINE = "fontra.plugin.strokes.outline";
const LAYER_SKELETON = "fontra.plugin.strokes.skeleton";
const PANEL_TAG = "fontra-strokes-panel";
const DIALOG_TAG = "fontra-strokes-dialog";
const SETTINGS_KEY = "fontra-plugin-strokes-settings";
const MENU_EXPAND_FONT = "Espandi le tracce del font…";
const DEFAULT_STROKE = { w: 80, pos: 0, capStart: "butt", capEnd: "butt", join: "miter" };

// ---------------------------------------------------------------------------
// Motore: da una linea con uno spessore al contorno pieno
//
// Tutto il calcolo si fa nello "spazio della penna": le x divise per lo
// spessore verticale, le y per quello orizzontale. Lì la penna è un cerchio di
// diametro 1, e i due spessori diversi vengono da soli tornando indietro.
//
// Il contorno si costruisce per più master insieme: prima si decide una
// struttura unica (in quanti pezzi dividere ogni curva, come fare ogni angolo),
// poi la si applica a ogni master. Così i contorni hanno gli stessi punti e il
// font variabile resta compatibile.
// ---------------------------------------------------------------------------

const EPS = 1e-9;
const MITER_LIMIT = 10; // come Illustrator: oltre, l'angolo vivo viene tagliato
const FIT_TOLERANCE = 1; // unità: errore massimo del contorno sulle curve
const MAX_PIECES = 6; // in quanti pezzi al massimo si divide una curva
const ARC = 0.5522847498; // maniglie di un quarto di cerchio

const vsub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const vadd = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
const vmul = (a, k) => ({ x: a.x * k, y: a.y * k });
const vdot = (a, b) => a.x * b.x + a.y * b.y;
const vcross = (a, b) => a.x * b.y - a.y * b.x;
const vlen = (a) => Math.hypot(a.x, a.y);
const vlerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const vperp = (a) => ({ x: -a.y, y: a.x }); // a sinistra della direzione
const vunit = (a) => {
  const l = vlen(a);
  return l > EPS ? { x: a.x / l, y: a.y / l } : null;
};

function curvePoint(c, t) {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const d = 3 * u * t * t;
  const e = t * t * t;
  return { x: a * c[0].x + b * c[1].x + d * c[2].x + e * c[3].x, y: a * c[0].y + b * c[1].y + d * c[2].y + e * c[3].y };
}

function curveDerivative(c, t) {
  const u = 1 - t;
  const p = vsub(c[1], c[0]);
  const q = vsub(c[2], c[1]);
  const r = vsub(c[3], c[2]);
  return {
    x: 3 * (u * u * p.x + 2 * u * t * q.x + t * t * r.x),
    y: 3 * (u * u * p.y + 2 * u * t * q.y + t * t * r.y),
  };
}

function splitCurve(c, t) {
  const ab = vlerp(c[0], c[1], t);
  const bc = vlerp(c[1], c[2], t);
  const cd = vlerp(c[2], c[3], t);
  const abc = vlerp(ab, bc, t);
  const bcd = vlerp(bc, cd, t);
  const m = vlerp(abc, bcd, t);
  return [
    [c[0], ab, abc, m],
    [m, bcd, cd, c[3]],
  ];
}

const isLine = (piece) => piece.length === 2;
const piecePoint = (piece, t) => (isLine(piece) ? vlerp(piece[0], piece[1], t) : curvePoint(piece, t));
const pieceEnd = (piece) => piece[piece.length - 1];

function cutPiece(piece, t0, t1) {
  if (isLine(piece)) return [vlerp(piece[0], piece[1], t0), vlerp(piece[0], piece[1], t1)];
  let c = piece;
  if (t1 < 1) c = splitCurve(c, t1)[0];
  if (t0 > 0) c = splitCurve(c, t1 > 0 ? t0 / t1 : 0)[1];
  return c;
}

// La direzione con cui un tratto parte e arriva (anche con le maniglie ritratte)
function startTangent(seg) {
  for (let i = 1; i < seg.length; i++) {
    const u = vunit(vsub(seg[i], seg[0]));
    if (u) return u;
  }
  return null;
}

function endTangent(seg) {
  const e = seg[seg.length - 1];
  for (let i = seg.length - 2; i >= 0; i--) {
    const u = vunit(vsub(e, seg[i]));
    if (u) return u;
  }
  return null;
}

// Contorno di Fontra ({ points, isClosed }) → tratti dritti e curve cubiche.
// Restituisce null se non c'è niente da tracciare.
function contourToSegments(contour) {
  let points = contour.points.map((p) => ({ x: p.x, y: p.y, type: p.type, smooth: !!p.smooth }));
  if (contour.isClosed) {
    const first = points.findIndex((p) => !p.type);
    if (first < 0) return null;
    points = [...points.slice(first), ...points.slice(0, first)];
  } else {
    // maniglie rimaste fuori dalle estremità (mentre si disegna)
    while (points.length && points[0].type) points.shift();
    while (points.length && points[points.length - 1].type) points.pop();
  }
  const nodes = points.filter((p) => !p.type);
  if (nodes.length < 2 && !(contour.isClosed && points.length > 2)) return null;
  const list = contour.isClosed ? [...points, points[0]] : points;
  const segments = [];
  const smooth = [nodes[0].smooth]; // per ogni nodo, se è liscio
  let start = list[0];
  let offs = [];
  for (const p of list.slice(1)) {
    if (p.type) {
      offs.push(p);
      continue;
    }
    if (!offs.length) {
      segments.push([start, p]);
      smooth.push(p.smooth);
    } else if (offs.length === 2 && offs[0].type === "cubic") {
      segments.push([start, offs[0], offs[1], p]);
      smooth.push(p.smooth);
    } else {
      // quadratiche: una curva cubica per ogni maniglia
      let from = start;
      offs.forEach((q, i) => {
        const to = i + 1 < offs.length ? vlerp(q, offs[i + 1], 0.5) : p;
        segments.push([from, vlerp(from, q, 2 / 3), vlerp(to, q, 2 / 3), to]);
        smooth.push(i + 1 < offs.length ? true : p.smooth);
        from = to;
      });
    }
    start = p;
    offs = [];
  }
  if (contour.isClosed) smooth.pop();
  return { segments, smooth, closed: !!contour.isClosed };
}

// Spessori e posizione, con i valori mancanti al loro posto
function normalizeStroke(stroke) {
  const w = Math.max(0, Number(stroke?.w) || 0);
  const h = stroke?.h === undefined || stroke?.h === null ? w : Math.max(0, Number(stroke.h) || 0);
  const pos = Math.max(-1, Math.min(1, Number(stroke?.pos) || 0));
  return {
    w: Math.max(w, 0.02),
    h: Math.max(h, 0.02),
    visible: w > 0 || h > 0,
    pos,
    capStart: stroke?.capStart || "butt",
    capEnd: stroke?.capEnd || stroke?.capStart || "butt",
    join: stroke?.join || "miter",
    fill: !!stroke?.fill,
  };
}

// Prepara un master: tratti nello spazio della penna e direzioni ai nodi
function prepareVariant(contour, stroke) {
  const base = contourToSegments(contour);
  if (!base) return null;
  const s = normalizeStroke(stroke);
  if (!s.visible) return null;
  const toPen = (p) => ({ x: p.x / s.w, y: p.y / s.h });
  const segments = base.segments.map((seg) => seg.map(toPen));
  const n = segments.length;
  const starts = segments.map(startTangent);
  const ends = segments.map(endTangent);
  // tratti di lunghezza zero: prendono la direzione del vicino
  for (let i = 0; i < n; i++) {
    if (starts[i]) continue;
    let near = null;
    for (let k = 1; k < n && !near; k++) near = ends[(i - k + n) % n] || starts[(i + k) % n];
    if (!near) return null;
    starts[i] = ends[i] = near;
  }
  // nodi lisci: una direzione sola per i due lati
  const corner = []; // corner[i]: il nodo prima del tratto i è un angolo
  for (let i = 0; i < n; i++) {
    if (i === 0 && !base.closed) {
      corner.push(false);
      continue;
    }
    const a = ends[(i - 1 + n) % n];
    const b = starts[i];
    const angle = Math.abs(Math.atan2(vcross(a, b), vdot(a, b)));
    const soft = angle < 0.03 || (base.smooth[i] && angle < 0.18);
    corner.push(!soft);
    if (soft) {
      const u = vunit(vadd(a, b));
      ends[(i - 1 + n) % n] = u;
      starts[i] = u;
    }
  }
  return { segments, starts, ends, corner, closed: base.closed, stroke: s };
}

// Una curva cubica che segue la parallela alla curva `c`, a distanza d (a
// sinistra se positiva), tra t0 e t1. Le direzioni alle estremità sono fisse,
// si cercano le lunghezze delle maniglie (metodo di Schneider).
function fitParallel(c, t0, t1, d, u0, u1) {
  const p0 = vadd(curvePoint(c, t0), vmul(vperp(u0), d));
  const p3 = vadd(curvePoint(c, t1), vmul(vperp(u1), d));
  if (Math.abs(d) < EPS) {
    const cut = cutPiece(c, t0, t1);
    return { piece: cut, error: 0, collapsed: false };
  }
  const N = 14;
  const samples = [];
  let backwards = 0;
  for (let i = 0; i <= N; i++) {
    const t = t0 + ((t1 - t0) * i) / N;
    let u = vunit(curveDerivative(c, t)) || (i < N / 2 ? u0 : u1);
    if (i === 0) u = u0;
    if (i === N) u = u1;
    samples.push(vadd(curvePoint(c, t), vmul(vperp(u), d)));
    if (i && vdot(vsub(samples[i], samples[i - 1]), vadd(u, u0)) < 0 && vdot(vsub(samples[i], samples[i - 1]), u) < 0) backwards++;
  }
  // la parallela torna indietro: la curva è più stretta dello spessore
  const collapsed = backwards > N / 2;
  const chord = vlen(vsub(p3, p0));
  if (collapsed || chord < 1e-6) {
    return { piece: [p0, vlerp(p0, p3, 1 / 3), vlerp(p0, p3, 2 / 3), p3], error: 0, collapsed: true };
  }
  const lengths = [0];
  for (let i = 1; i <= N; i++) lengths.push(lengths[i - 1] + vlen(vsub(samples[i], samples[i - 1])));
  let us = lengths.map((l) => l / lengths[N]);
  let piece = null;
  for (let iteration = 0; iteration < 7; iteration++) {
    let a11 = 0;
    let a12 = 0;
    let a22 = 0;
    let r1 = 0;
    let r2 = 0;
    for (let i = 1; i < N; i++) {
      const t = us[i];
      const v = 1 - t;
      const b1 = 3 * v * v * t;
      const b2 = 3 * v * t * t;
      const A1 = vmul(u0, b1);
      const A2 = vmul(u1, -b2);
      const base = vadd(vmul(p0, v * v * v + b1), vmul(p3, b2 + t * t * t));
      const r = vsub(samples[i], base);
      a11 += vdot(A1, A1);
      a12 += vdot(A1, A2);
      a22 += vdot(A2, A2);
      r1 += vdot(A1, r);
      r2 += vdot(A2, r);
    }
    const det = a11 * a22 - a12 * a12;
    let a = chord / 3;
    let b = chord / 3;
    if (Math.abs(det) > 1e-14) {
      a = (r1 * a22 - r2 * a12) / det;
      b = (a11 * r2 - a12 * r1) / det;
    }
    const limit = lengths[N];
    a = Math.max(0, Math.min(a, limit));
    b = Math.max(0, Math.min(b, limit));
    piece = [p0, vadd(p0, vmul(u0, a)), vsub(p3, vmul(u1, b)), p3];
    // parametri: il punto della curva più vicino a ogni campione
    us = us.map((t, i) => {
      if (i === 0) return 0;
      if (i === N) return 1;
      const q = vsub(curvePoint(piece, t), samples[i]);
      const q1 = curveDerivative(piece, t);
      const q2 = {
        x: 6 * ((1 - t) * (piece[2].x - 2 * piece[1].x + piece[0].x) + t * (piece[3].x - 2 * piece[2].x + piece[1].x)),
        y: 6 * ((1 - t) * (piece[2].y - 2 * piece[1].y + piece[0].y) + t * (piece[3].y - 2 * piece[2].y + piece[1].y)),
      };
      const den = vdot(q1, q1) + vdot(q, q2);
      if (Math.abs(den) < 1e-12) return t;
      return Math.max(0, Math.min(1, t - vdot(q, q1) / den));
    });
  }
  let error = 0;
  for (let i = 1; i < N; i++) error = Math.max(error, vlen(vsub(curvePoint(piece, us[i]), samples[i])));
  return { piece, error: backwards ? Math.min(error, FIT_TOLERANCE * 0.001) : error, collapsed: false };
}

// Le parallele di un tratto, diviso in `count` pezzi
function offsetSegment(variant, i, d, count) {
  const seg = variant.segments[i];
  const u0 = variant.starts[i];
  const u1 = variant.ends[i];
  if (isLine(seg)) {
    return { pieces: [[vadd(seg[0], vmul(vperp(u0), d)), vadd(seg[1], vmul(vperp(u1), d))]], error: 0, collapsed: false };
  }
  const pieces = [];
  let error = 0;
  let collapsed = 0;
  let from = u0;
  for (let k = 0; k < count; k++) {
    const t0 = k / count;
    const t1 = (k + 1) / count;
    const to = k + 1 === count ? u1 : vunit(curveDerivative(seg, t1)) || u1;
    const fit = fitParallel(seg, t0, t1, d, from, to);
    pieces.push(fit.piece);
    error = Math.max(error, fit.error);
    if (fit.collapsed) collapsed++;
    from = to;
  }
  return { pieces, error, collapsed: collapsed === count };
}

function piecesNeeded(variant, i, distances) {
  if (isLine(variant.segments[i])) return 1;
  const unit = Math.max(variant.stroke.w, variant.stroke.h);
  for (let count = 1; count < MAX_PIECES; count++) {
    const error = Math.max(...distances.map((d) => offsetSegment(variant, i, d, count).error));
    if (error * unit <= FIT_TOLERANCE) return count;
  }
  return MAX_PIECES;
}

// Il punto in cui due pezzi consecutivi si incrociano, il più vicino al nodo
function crossPieces(a, b) {
  const steps = (piece) => (isLine(piece) ? 1 : 20);
  const na = steps(a);
  const nb = steps(b);
  const pa = Array.from({ length: na + 1 }, (_, i) => piecePoint(a, i / na));
  const pb = Array.from({ length: nb + 1 }, (_, i) => piecePoint(b, i / nb));
  let best = null;
  for (let i = na - 1; i >= 0; i--) {
    const r = vsub(pa[i + 1], pa[i]);
    for (let j = 0; j < nb; j++) {
      const s = vsub(pb[j + 1], pb[j]);
      const den = vcross(r, s);
      if (Math.abs(den) < 1e-14) continue;
      const w = vsub(pb[j], pa[i]);
      const t = vcross(w, s) / den;
      const u = vcross(w, r) / den;
      if (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9) continue;
      const ta = (i + t) / na;
      const tb = (j + u) / nb;
      const cost = 1 - ta + tb;
      if (!best || cost < best.cost) best = { ta, tb, cost };
    }
  }
  if (!best) return null;
  let { ta, tb } = best;
  const slope = (piece, t) => (isLine(piece) ? vsub(piece[1], piece[0]) : curveDerivative(piece, t));
  for (let k = 0; k < 6; k++) {
    const f = vsub(piecePoint(a, ta), piecePoint(b, tb));
    const da = slope(a, ta);
    const db = slope(b, tb);
    const det = -da.x * db.y + da.y * db.x;
    if (Math.abs(det) < 1e-14) break;
    ta -= (-f.x * db.y + f.y * db.x) / det;
    tb -= (da.x * f.y - da.y * f.x) / det;
  }
  if (!(ta >= -1e-6 && ta <= 1 + 1e-6 && tb >= -1e-6 && tb <= 1 + 1e-6)) ({ ta, tb } = best);
  ta = Math.max(0, Math.min(1, ta));
  tb = Math.max(0, Math.min(1, tb));
  return { ta, tb, point: vlerp(piecePoint(a, ta), piecePoint(b, tb), 0.5) };
}

function trimAt(a, b, cross) {
  const na = cutPiece(a, 0, cross.ta);
  const nb = cutPiece(b, cross.tb, 1);
  na[na.length - 1] = cross.point;
  nb[0] = cross.point;
  return [na, nb];
}

// Un lato (a distanza d) di tutti i master insieme. Restituisce, per ogni
// master, la lista dei punti; { on: true } sul contorno, altrimenti maniglia.
function buildSide(variants, side, counts, join) {
  const n = variants[0].segments.length;
  const closed = variants[0].closed;
  const ds = variants.map((v) => (side === "left" ? (1 - v.stroke.pos) / 2 : -(1 + v.stroke.pos) / 2));
  const flat = ds.every((d) => Math.abs(d) < EPS); // questo lato è la linea stessa
  const data = variants.map((v, vi) => v.segments.map((_, i) => offsetSegment(v, i, ds[vi], counts[i])));

  // 1. Tratti che spariscono dentro lo spessore (curve strette, all'interno):
  // i due vicini si tagliano dove si incrociano e il tratto si riduce a un punto
  const dropped = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) continue;
    if (n < 3) break;
    const prev = (i - 1 + n) % n;
    const next = (i + 1) % n;
    if (dropped[prev]) continue;
    let all = true;
    const cuts = data.map((segs, vi) => {
      const v = variants[vi];
      if (!segs[i].collapsed || v.corner[i] || v.corner[next]) {
        all = false;
        return null;
      }
      const cross = crossPieces(segs[prev].pieces[segs[prev].pieces.length - 1], segs[next].pieces[0]);
      if (!cross) all = false;
      return cross;
    });
    cuts.forEach((cross, vi) => {
      if (!cross) return;
      const segs = data[vi];
      const a = segs[prev].pieces;
      const b = segs[next].pieces;
      [a[a.length - 1], b[0]] = trimAt(a[a.length - 1], b[0], cross);
      segs[i].pieces = segs[i].pieces.map(() => [cross.point, cross.point, cross.point, cross.point]);
      segs[i].point = cross.point;
    });
    if (all) dropped[i] = true;
  }

  // 2. Angoli. La forma di ogni angolo è la stessa in tutti i master.
  const joins = new Array(n).fill(null); // joins[i]: tra il tratto i-1 e il tratto i
  for (let i = closed ? 0 : 1; i < n; i++) {
    const prev = (i - 1 + n) % n;
    if (dropped[i] || dropped[prev]) {
      joins[i] = { type: "point" };
      continue;
    }
    if (flat || variants.every((v) => !v.corner[i])) {
      joins[i] = { type: "point" };
      continue;
    }
    const infos = variants.map((v, vi) => {
      const d = ds[vi];
      const u = v.ends[prev];
      const w = v.starts[i];
      const node = v.segments[i][0];
      const angle = Math.atan2(vcross(u, w), vdot(u, w));
      const a = data[vi][prev].pieces;
      const b = data[vi][i].pieces;
      const q0 = pieceEnd(a[a.length - 1]);
      const q1 = b[0][0];
      const info = { u, w, node, angle, q0, q1, d, vi };
      if (!v.corner[i] || Math.abs(d) < EPS) info.kind = "flat";
      else if (angle * d < 0 || Math.abs(Math.abs(angle) - Math.PI) < 1e-6) {
        info.kind = "outer";
        info.ratio = 1 / Math.max(Math.abs(Math.cos(angle / 2)), 1e-6);
      } else {
        info.kind = "inner";
        info.cross = crossPieces(a[a.length - 1], b[0]);
      }
      return info;
    });
    const anyOuter = infos.some((o) => o.kind === "outer");
    let type;
    let arcs = 1;
    if (anyOuter) {
      type = join;
      if (type === "miter" && infos.some((o) => o.kind === "outer" && o.ratio > MITER_LIMIT)) type = "bevel";
      if (type === "round") arcs = infos.some((o) => o.kind === "outer" && Math.abs(o.angle) > 1.75) ? 2 : 1;
    } else {
      type = infos.every((o) => o.kind === "flat" || o.cross) ? "point" : "bevel";
    }
    for (const o of infos) {
      if (o.kind === "inner" && o.cross) {
        const a = data[o.vi][prev].pieces;
        const b = data[o.vi][i].pieces;
        [a[a.length - 1], b[0]] = trimAt(a[a.length - 1], b[0], o.cross);
        o.q0 = o.q1 = o.cross.point;
      } else if (o.kind === "flat") {
        o.q0 = o.q1 = vlerp(o.q0, o.q1, 0.5);
      }
    }
    joins[i] = { type, arcs, infos };
  }

  // 3. I punti
  return variants.map((v, vi) => {
    const out = [];
    const on = (p, smooth = false) => out.push({ x: p.x, y: p.y, on: true, smooth });
    const off = (p) => out.push({ x: p.x, y: p.y, on: false });
    const segs = data[vi];
    const curved = (i) => !isLine(v.segments[i]);
    const emitJoin = (i) => {
      const prev = (i - 1 + n) % n;
      const j = joins[i];
      const a = segs[prev].pieces;
      const b = segs[i].pieces;
      if (j.type === "point") {
        const p = dropped[i] ? segs[i].point : dropped[prev] ? segs[prev].point : null;
        const corner = !!p || v.corner[i];
        const q = p || (j.infos ? vlerp(j.infos[vi].q0, j.infos[vi].q1, 0.5) : vlerp(pieceEnd(a[a.length - 1]), b[0][0], 0.5));
        on(q, !corner && (curved(prev) || curved(i)));
        return;
      }
      const o = j.infos[vi];
      if (j.type === "bevel") {
        on(o.q0);
        on(o.q1);
        return;
      }
      if (j.type === "miter") {
        let m = vlerp(o.q0, o.q1, 0.5);
        if (o.kind === "outer") {
          const bis = vunit(vsub(vperp(o.u), vmul(vperp(o.w), -1))) || vperp(o.u);
          m = vadd(o.node, vmul(bis, o.d * o.ratio));
        }
        if (curved(prev)) on(o.q0);
        on(m);
        if (curved(i)) on(o.q1);
        return;
      }
      // tondo
      on(o.q0, o.kind === "outer");
      for (let k = 0; k < j.arcs; k++) {
        if (o.kind !== "outer") {
          off(vlerp(o.q0, o.q1, 1 / 3));
          off(vlerp(o.q0, o.q1, 2 / 3));
          on(o.q1);
          continue;
        }
        const step = o.angle / j.arcs;
        const at = (angle) => {
          const c = Math.cos(angle);
          const s = Math.sin(angle);
          const u = { x: o.u.x * c - o.u.y * s, y: o.u.x * s + o.u.y * c };
          return { u, p: vadd(o.node, vmul(vperp(u), o.d)) };
        };
        const from = at(step * k);
        const to = at(step * (k + 1));
        const len = (4 / 3) * Math.tan(Math.abs(step) / 4) * Math.abs(o.d);
        off(vadd(from.p, vmul(from.u, len)));
        off(vsub(to.p, vmul(to.u, len)));
        on(k + 1 === j.arcs ? o.q1 : to.p, true);
      }
    };
    const emitSegment = (i) => {
      if (dropped[i]) return;
      const pieces = segs[i].pieces;
      pieces.forEach((piece, k) => {
        if (!isLine(piece)) {
          off(piece[1]);
          off(piece[2]);
        }
        if (k + 1 < pieces.length) on(pieceEnd(piece), true);
      });
    };
    if (closed) {
      for (let i = 0; i < n; i++) {
        if (!(dropped[i])) emitJoin(i);
        emitSegment(i);
      }
    } else {
      on(segs[0].pieces[0][0]);
      emitSegment(0);
      for (let i = 1; i < n; i++) {
        if (!dropped[i]) emitJoin(i);
        emitSegment(i);
      }
      const last = segs[n - 1].pieces;
      on(pieceEnd(last[last.length - 1]));
    }
    return out;
  });
}

// Con due spessori diversi l'estremità piatta di una diagonale, nello spazio
// della penna, non è perpendicolare: la si raddrizza nello spazio vero
function squareEnds(points, variant, atEnd) {
  const { w, h } = variant.stroke;
  if (Math.abs(w - h) < 1e-6) return;
  const n = variant.segments.length;
  const seg = atEnd ? variant.segments[n - 1] : variant.segments[0];
  const node = atEnd ? seg[seg.length - 1] : seg[0];
  const u = atEnd ? variant.ends[n - 1] : variant.starts[0];
  const real = vunit({ x: u.x * w, y: u.y * h });
  const i = atEnd ? points.length - 1 : 0;
  const q = points[i];
  const s = (q.x - node.x) * w * real.x + (q.y - node.y) * h * real.y;
  const shift = { x: (-s * real.x) / w, y: (-s * real.y) / h };
  const j = atEnd ? i - 1 : i + 1;
  points[i] = { ...q, x: q.x + shift.x, y: q.y + shift.y };
  if (points[j] && !points[j].on) points[j] = { ...points[j], x: points[j].x + shift.x, y: points[j].y + shift.y };
}

// L'estremità: i punti tra la fine di un lato e l'inizio dell'altro
function capPoints(cap, from, to, node, u) {
  if (cap === "square") {
    const e = vmul(u, 0.5);
    return [
      { ...vadd(from, e), on: true },
      { ...vadd(to, e), on: true },
    ];
  }
  if (cap === "round") {
    const c = vlerp(from, to, 0.5);
    const r = vmul(vsub(to, from), 0.5);
    const e = vmul(u, 0.5);
    const tip = vadd(c, e);
    return [
      { ...vadd(from, vmul(e, ARC)), on: false },
      { ...vsub(tip, vmul(r, ARC)), on: false },
      { ...tip, on: true, smooth: true },
      { ...vadd(tip, vmul(r, ARC)), on: false },
      { ...vadd(to, vmul(e, ARC)), on: false },
    ];
  }
  return [];
}

function toContour(points, stroke, round) {
  const r = round ? Math.round : (x) => x;
  return {
    isClosed: true,
    points: points.map((p) => {
      const q = { x: r(p.x * stroke.w), y: r(p.y * stroke.h) };
      if (!p.on) q.type = "cubic";
      else if (p.smooth) q.smooth = true;
      return q;
    }),
  };
}

function segmentsArea(variant) {
  let s = 0;
  for (const seg of variant.segments) {
    const steps = isLine(seg) ? 1 : 8;
    let a = seg[0];
    for (let k = 1; k <= steps; k++) {
      const b = piecePoint(seg, k / steps);
      s += vcross(a, b);
      a = b;
    }
  }
  return s / 2;
}

// Espande lo stesso contorno in tutti i master insieme.
// items: [{ contour: { points, isClosed }, stroke }]
// Restituisce, per ogni master, l'elenco dei contorni pieni; tutti con la
// stessa struttura. null se il contorno non si può espandere.
function expandContours(items, { round = false } = {}) {
  const variants = items.map(({ contour, stroke }) => prepareVariant(contour, stroke));
  if (variants.some((v) => !v)) return null;
  const n = variants[0].segments.length;
  const closed = variants[0].closed;
  if (
    variants.some(
      (v) => v.segments.length !== n || v.closed !== closed || v.segments.some((s, i) => s.length !== variants[0].segments[i].length)
    )
  ) {
    return null;
  }
  const { join, capStart, capEnd, fill } = variants[0].stroke;
  const counts = variants[0].segments.map((_, i) =>
    Math.max(...variants.map((v) => piecesNeeded(v, i, [(1 - v.stroke.pos) / 2, -(1 + v.stroke.pos) / 2])))
  );
  const right = buildSide(variants, "right", counts, join);
  const left = buildSide(variants, "left", counts, join);
  if (closed) {
    const ccw = segmentsArea(variants[0]) >= 0;
    return variants.map((v, vi) => {
      const reversed = [...left[vi]].reverse();
      const k = reversed.findIndex((p) => p.on);
      const inner = [...reversed.slice(k), ...reversed.slice(0, k)];
      const contours = [toContour(right[vi], v.stroke, round), toContour(inner, v.stroke, round)];
      // antiorario: il lato destro è quello esterno
      const ordered = ccw ? contours : contours.reverse();
      return fill ? [ordered[0]] : ordered;
    });
  }
  return variants.map((v, vi) => {
    const r = [...right[vi]];
    const l = [...left[vi]];
    if (capStart !== "round") {
      squareEnds(r, v, false);
      squareEnds(l, v, false);
    }
    if (capEnd !== "round") {
      squareEnds(r, v, true);
      squareEnds(l, v, true);
    }
    const lastSeg = v.segments[n - 1];
    const endCap = capPoints(capEnd, r[r.length - 1], l[l.length - 1], pieceEnd(lastSeg), v.ends[n - 1]);
    const startCap = capPoints(capStart, l[0], r[0], v.segments[0][0], vmul(v.starts[0], -1));
    if (capEnd === "round") {
      r[r.length - 1] = { ...r[r.length - 1], smooth: true };
      l[l.length - 1] = { ...l[l.length - 1], smooth: true };
    }
    if (capStart === "round") {
      r[0] = { ...r[0], smooth: true };
      l[0] = { ...l[0], smooth: true };
    }
    // estremità quadrata dopo un tratto dritto: il punto sulla linea non serve
    if (capEnd === "square" && isLine(lastSeg)) {
      r.pop();
      l.pop();
    }
    if (capStart === "square" && isLine(v.segments[0])) {
      r.shift();
      l.shift();
    }
    return [toContour([...r, ...endCap, ...l.reverse(), ...startCap], v.stroke, round)];
  });
}

// ---------------------------------------------------------------------------
// Utilità
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const escapeHTML = (text) =>
  String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (v) => (Number.isFinite(v) ? String(Math.round(v * 10) / 10) : "");

function loadJSON(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;
  } catch (error) {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    // valido solo per questa sessione
  }
}

// "120", "60*2", e relativi al valore attuale: "+20", "--20", "*2", "/2"
function evaluateInput(text, current) {
  let s = String(text).trim().replace(/,/g, ".");
  if (!s) return null;
  if (Number.isFinite(current)) {
    if (/^[+*/]/.test(s)) s = `(${current})${s}`;
    else if (s.startsWith("--")) s = `(${current})-${s.slice(2)}`;
  }
  if (!/^[-+*/().\d\s]+$/.test(s)) return null;
  try {
    const v = Function(`"use strict"; return (${s});`)();
    return Number.isFinite(v) ? v : null;
  } catch (error) {
    return null;
  }
}

function selectedPoints(selection) {
  const result = [];
  for (const item of selection || []) {
    const [type, index] = String(item).split("/");
    if (type === "point" && Number.isFinite(parseInt(index, 10))) result.push(parseInt(index, 10));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Lo spessore nei nodi
// ---------------------------------------------------------------------------

function contourRange(path, ci) {
  return [ci > 0 ? path.contourInfo[ci - 1].endPoint + 1 : 0, path.contourInfo[ci].endPoint];
}

// Lo spessore di un contorno: il primo che si trova tra i suoi nodi
function strokeOfContour(path, ci) {
  const attributes = path?.pointAttributes;
  if (!attributes || !path.contourInfo[ci]) return null;
  const [start, end] = contourRange(path, ci);
  for (let i = start; i <= end; i++) if (attributes[i]?.[STROKE_KEY]) return attributes[i][STROKE_KEY];
  return null;
}

const hasStrokes = (path) => !!path?.pointAttributes?.some((a) => a?.[STROKE_KEY]);

// Scrive lo spessore su tutti i nodi del contorno: così resta anche se poi si
// cancella il primo. stroke = null lo toglie.
function setContourStroke(path, ci, stroke) {
  const [start, end] = contourRange(path, ci);
  const count = path.pointTypes.length;
  const attributes = Array.from({ length: count }, (_, i) => {
    const a = path.pointAttributes?.[i];
    return a ? { ...a } : null;
  });
  for (let i = start; i <= end; i++) {
    const a = { ...(attributes[i] || {}) };
    delete a[STROKE_KEY];
    if (stroke && !(path.pointTypes[i] & 0x07)) a[STROKE_KEY] = { ...stroke };
    attributes[i] = Object.keys(a).length ? a : null;
  }
  path.pointAttributes = attributes.some((a) => a) ? attributes : null;
}

function cleanStroke(stroke) {
  const s = { ...stroke };
  if (s.h === null || s.h === undefined || s.h === s.w) delete s.h;
  if (!s.fill) delete s.fill;
  return s;
}

// Lo spessore quando il tracciato viene trasformato (componenti specchiati o
// scalati): scala e specchio si riportano su spessori e lato; il resto resta
// come matrice, applicata dopo l'espansione
function transformStroke(stroke, t) {
  const { xx, xy, yx, yy } = t;
  if ([xx, xy, yx, yy].some((v) => !Number.isFinite(v))) return stroke;
  if (xx === 1 && yy === 1 && !xy && !yx) return stroke;
  const w = stroke.w;
  const h = stroke.h ?? w;
  const flip = xx * yy - xy * yx < 0;
  const pos = (stroke.pos || 0) * (flip ? -1 : 1);
  if (!stroke.m) {
    if (Math.abs(xy) < 1e-9 && Math.abs(yx) < 1e-9) {
      return cleanStroke({ ...stroke, w: w * Math.abs(xx), h: h * Math.abs(yy), pos });
    }
    if (Math.abs(xx) < 1e-9 && Math.abs(yy) < 1e-9) {
      return cleanStroke({ ...stroke, w: h * Math.abs(yx), h: w * Math.abs(xy), pos });
    }
    const a = Math.hypot(xx, xy);
    const b = Math.hypot(yx, yy);
    if (w === h && Math.abs(a - b) < 1e-6 && Math.abs(xx * yx + xy * yy) < 1e-6) {
      return cleanStroke({ ...stroke, w: w * a, h: h * a, pos });
    }
  }
  const [a, b, c, d] = stroke.m || [1, 0, 0, 1];
  return { ...stroke, m: [xx * a + yx * b, xy * a + yy * b, xx * c + yx * d, xy * c + yy * d] };
}

// Espande un contorno in tutti i master insieme (items: [{ contour, stroke }])
function expandItems(items, options) {
  const prepared = items.map(({ contour, stroke }) => {
    const m = stroke.m;
    const det = m ? m[0] * m[3] - m[1] * m[2] : 1;
    if (!m || Math.abs(det) < 1e-9) return { contour, stroke, m: null };
    const points = contour.points.map((p) => ({
      ...p,
      x: (p.x * m[3] - p.y * m[2]) / det,
      y: (p.y * m[0] - p.x * m[1]) / det,
    }));
    return { contour: { ...contour, points }, stroke, m, det };
  });
  const anyMatrix = prepared.some((p) => p.m);
  const result = expandContours(prepared, anyMatrix ? {} : options);
  if (!result || !anyMatrix) return result;
  const r = options?.round ? Math.round : (x) => x;
  return result.map((contours, i) => {
    const { m, det } = prepared[i];
    return contours.map((c) => {
      const points = c.points.map((p) =>
        m ? { ...p, x: r(p.x * m[0] + p.y * m[2]), y: r(p.x * m[1] + p.y * m[3]) } : { ...p, x: r(p.x), y: r(p.y) }
      );
      if (m && det < 0) points.reverse();
      const k = points.findIndex((p) => !p.type);
      return { ...c, points: [...points.slice(k), ...points.slice(0, k)] };
    });
  });
}

// Il tracciato con le tracce già trasformate in contorni pieni (per disegnarlo)
function expandPath(path) {
  if (!hasStrokes(path)) return path;
  const result = new path.constructor();
  for (let ci = 0; ci < path.contourInfo.length; ci++) {
    const contour = path.getUnpackedContour(ci);
    const stroke = strokeOfContour(path, ci);
    let expanded = null;
    if (stroke) {
      try {
        expanded = expandItems([{ contour, stroke }]);
      } catch (error) {
        console.warn("[Tracce]", error);
      }
    }
    for (const c of expanded?.[0] || [contour]) {
      result.appendUnpackedContour({ isClosed: c.isClosed, points: c.points.map(({ attrs, ...p }) => p) });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Fontra mostra le tracce ovunque: testo, panoramica, componenti, margini.
// Si aggiungono tre comportamenti alle classi di Fontra, senza cambiare i dati:
// - il disegno "appiattito" di un glifo ha le tracce già espanse;
// - tra un master e l'altro lo spessore si interpola con il resto;
// - un componente scalato o specchiato scala e specchia anche lo spessore.
// ---------------------------------------------------------------------------

function combineAttributes(a, b, op) {
  if (!a?.some((x) => x?.[STROKE_KEY]) && !b?.some((x) => x?.[STROKE_KEY])) return undefined;
  const n = Math.max(a?.length || 0, b?.length || 0);
  const result = new Array(n);
  for (let i = 0; i < n; i++) {
    const x = a?.[i];
    const y = b?.[i];
    const s = x?.[STROKE_KEY];
    const t = y?.[STROKE_KEY];
    if (!s && !t) {
      result[i] = x || y || null;
      continue;
    }
    const base = s || t;
    let next;
    if (s && t) {
      const k = op === "sub" ? -1 : 1;
      next = {
        ...base,
        w: s.w + k * t.w,
        h: (s.h ?? s.w) + k * (t.h ?? t.w),
        pos: (s.pos || 0) + k * (t.pos || 0),
      };
    } else if (op === "sub" || !s) {
      next = { ...base, w: 0, h: 0, pos: 0 }; // manca in un master: nessuna differenza
    } else next = base;
    result[i] = { ...(x || y), [STROKE_KEY]: next };
  }
  return result;
}

function installPatches(StaticGlyph, Path) {
  const factories = StaticGlyph._representationFactories;
  if (!factories?.flattenedPath || !factories.componentsPath) return false;
  if (factories.__strokes) return true;
  factories.__strokes = true;

  const componentsPath = factories.componentsPath;
  factories.componentsPath = (glyph, argument) => {
    for (const component of glyph.components || []) {
      if (!hasStrokes(component.path)) continue;
      component.path = expandPath(component.path);
      for (const key of ["_path2d", "_bounds", "_controlBounds", "_convexHull", "_unpackedContours"]) {
        component[key] = undefined;
      }
    }
    return componentsPath(glyph, argument);
  };
  const flattenedPath = factories.flattenedPath;
  factories.flattenedPath = (glyph, argument) => expandPath(flattenedPath(glyph, argument));

  const proto = Path.prototype;
  const { addItemwise, subItemwise, mulScalar, transformed } = proto;
  proto.addItemwise = function (other) {
    const result = addItemwise.call(this, other);
    const attributes = combineAttributes(this.pointAttributes, other?.pointAttributes, "add");
    if (attributes) result.pointAttributes = attributes;
    return result;
  };
  proto.subItemwise = function (other) {
    const result = subItemwise.call(this, other);
    const attributes = combineAttributes(this.pointAttributes, other?.pointAttributes, "sub");
    if (attributes) result.pointAttributes = attributes;
    return result;
  };
  proto.mulScalar = function (scalar) {
    const result = mulScalar.call(this, scalar);
    if (hasStrokes(this)) {
      result.pointAttributes = this.pointAttributes.map((a) => {
        const s = a?.[STROKE_KEY];
        if (!s) return a;
        return { ...a, [STROKE_KEY]: { ...s, w: s.w * scalar, h: (s.h ?? s.w) * scalar, pos: (s.pos || 0) * scalar } };
      });
    }
    return result;
  };
  proto.transformed = function (transformation) {
    const result = transformed.call(this, transformation);
    if (hasStrokes(this)) {
      result.pointAttributes = this.pointAttributes.map((a) =>
        a?.[STROKE_KEY] ? { ...a, [STROKE_KEY]: transformStroke(a[STROKE_KEY], transformation) } : a
      );
    }
    return result;
  };
  return true;
}

function glyphHasStrokes(varGlyph) {
  return Object.values(varGlyph?.glyph?.layers || {}).some((layer) => hasStrokes(layer.glyph?.path));
}

// Le classi di Fontra non sono raggiungibili direttamente: si prendono da un
// glifo qualsiasi (in un font vuoto si aspetta il primo)
async function patchFontra(fc) {
  if (fc.__strokesPatched) return;
  for (;;) {
    const name = Object.keys(fc.glyphMap || {})[0];
    const instance = name ? await fc.getGlyphInstance(name, {}).catch(() => null) : null;
    if (instance?.instance?.path) {
      if (!installPatches(instance.constructor, instance.instance.path.constructor)) {
        console.warn("[Tracce] Questa versione di Fontra disegna i glifi in un modo diverso: le tracce non si vedono.");
        return;
      }
      break;
    }
    await sleep(500);
  }
  fc.__strokesPatched = true;
  // i glifi già caricati vanno ridisegnati
  let names = [];
  try {
    names = [...fc.getCachedGlyphNames()];
  } catch (error) {
    names = Object.keys(fc.glyphMap || {});
  }
  for (const name of names) {
    const varGlyph = await fc.getGlyph(name).catch(() => null);
    if (glyphHasStrokes(varGlyph)) await fc.glyphChanged(name, { senderID: "strokes-plugin" });
  }
}

// I master di un glifo: [{ layerName, name, sourceIndex }], un livello una volta sola
async function mastersOfGlyph(fc, varGlyph) {
  let sources = {};
  try {
    sources = (await fc.getSources?.()) || fc.sources || {};
  } catch (error) {
    sources = fc.sources || {};
  }
  const masters = [];
  const seen = new Set();
  varGlyph.sources.forEach((source, sourceIndex) => {
    if (source.inactive || seen.has(source.layerName) || !varGlyph.glyph.layers[source.layerName]) return;
    seen.add(source.layerName);
    masters.push({
      layerName: source.layerName,
      name: sources[source.locationBase]?.name || source.name || source.layerName,
      sourceIndex,
    });
  });
  return masters;
}

// Espande le tracce scelte (indici dei contorni) in tutti i livelli insieme.
// paths: tracciati di Fontra. Restituisce i contorni nuovi per livello, e se i
// master sono rimasti compatibili.
function planExpansion(paths, contourIndices) {
  let compatible = true;
  const plan = new Map(); // ci → per ogni livello, i contorni nuovi (o null)
  for (const ci of contourIndices) {
    const items = paths.map((path) => {
      const stroke = strokeOfContour(path, ci);
      return stroke ? { contour: path.getUnpackedContour(ci), stroke } : null;
    });
    const present = items.filter((x) => x);
    if (!present.length) continue;
    // in un master manca lo spessore: prende quello di un altro master
    const same = paths.every((path) => ci < path.contourInfo.length);
    const filled = items.map((item, i) =>
      item || (same ? { contour: paths[i].getUnpackedContour(ci), stroke: present[0].stroke } : null)
    );
    let result = filled.every((x) => x) ? expandItems(filled, { round: true }) : null;
    if (!result) {
      compatible = paths.length < 2 && compatible;
      result = items.map((item) => (item ? expandItems([item], { round: true })?.[0] || null : null));
    }
    plan.set(ci, result);
  }
  return { plan, compatible };
}

function stripAttributes(contour) {
  return { isClosed: contour.isClosed, points: contour.points };
}

// ---------------------------------------------------------------------------
// Pannello
// ---------------------------------------------------------------------------

const icon = (body) => `<svg viewBox="0 0 26 18" width="26" height="18" aria-hidden="true">${body}</svg>`;
const BAR = 'fill="currentColor" opacity="0.28"';
const LINE = 'fill="none" stroke="#3b82f6" stroke-width="1.6"';
const ICONS = {
  posLeft: icon(`<rect x="2" y="3" width="22" height="7" ${BAR}/><path d="M2 10H22M19 7l3 3-3 3" ${LINE}/>`),
  posCenter: icon(`<rect x="2" y="5.5" width="22" height="7" ${BAR}/><path d="M2 9H22M19 6l3 3-3 3" ${LINE}/>`),
  posRight: icon(`<rect x="2" y="8" width="22" height="7" ${BAR}/><path d="M2 8H22M19 5l3 3-3 3" ${LINE}/>`),
  posInside: icon(`<path d="M6 2H20V16H6ZM10 6V12H16V6Z" fill-rule="evenodd" ${BAR}/><rect x="6" y="2" width="14" height="14" ${LINE}/>`),
  posMiddle: icon(`<path d="M5 1H21V17H5ZM9 5V13H17V5Z" fill-rule="evenodd" ${BAR}/><rect x="7" y="3" width="12" height="12" ${LINE}/>`),
  posOutside: icon(`<path d="M5 1H21V17H5ZM9 5V13H17V5Z" fill-rule="evenodd" ${BAR}/><rect x="9" y="5" width="8" height="8" ${LINE}/>`),
  butt: icon(`<rect x="2" y="4" width="14" height="10" ${BAR}/><path d="M2 9H16" ${LINE}/><circle cx="16" cy="9" r="2" fill="#3b82f6"/>`),
  square: icon(`<rect x="2" y="4" width="19" height="10" ${BAR}/><path d="M2 9H16" ${LINE}/><circle cx="16" cy="9" r="2" fill="#3b82f6"/>`),
  round: icon(`<path d="M2 4H16A5 5 0 0 1 16 14H2Z" ${BAR}/><path d="M2 9H16" ${LINE}/><circle cx="16" cy="9" r="2" fill="#3b82f6"/>`),
  miter: icon(`<path d="M5 17V2H23V10H13V17Z" ${BAR}/><path d="M9 17V6H23" ${LINE}/>`),
  roundJoin: icon(`<path d="M5 17V6A4 4 0 0 1 9 2H23V10H13V17Z" ${BAR}/><path d="M9 17V6H23" ${LINE}/>`),
  bevel: icon(`<path d="M5 17V6L9 2H23V10H13V17Z" ${BAR}/><path d="M9 17V6H23" ${LINE}/>`),
};

const PANEL_CSS = `
  :host { all: initial; }
  .panel {
    position: fixed; z-index: 28; width: 252px;
    font-family: fontra-ui-regular, -apple-system, system-ui, sans-serif; font-size: 12px;
    color: var(--ui-element-foreground-color, #222);
    background: var(--ui-element-background-color, #fff);
    border-radius: 10px; box-shadow: 0 4px 18px #0003, 0 0 0 0.5px #0003; user-select: none;
  }
  .header { display: flex; align-items: center; gap: 4px; padding: 7px 8px 5px 11px; cursor: grab; }
  .header:active { cursor: grabbing; }
  .title { flex: 1; font-weight: bold; font-size: 12.5px; }
  .title span { font-weight: normal; opacity: 0.6; margin-left: 4px; }
  .header button { border: none; background: transparent; color: inherit; cursor: pointer; font-size: 14px; opacity: 0.55; padding: 0 5px; }
  .header button:hover { opacity: 1; }
  .body { display: flex; flex-direction: column; gap: 9px; padding: 2px 11px 11px; }
  .collapsed .body { display: none; }
  .row { display: grid; grid-template-columns: 62px 1fr; align-items: center; gap: 6px; }
  .cap { opacity: 0.62; }
  .seg { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; background: #8881; border-radius: 6px; padding: 2px; }
  .seg button {
    border: none; background: transparent; color: inherit; border-radius: 4px; padding: 3px 0 1px; cursor: pointer; line-height: 0;
  }
  .seg button:hover { background: #8882; }
  .seg button.on { background: #3b82f62e; box-shadow: inset 0 0 0 1px #3b82f6; }
  .widths { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .field { display: grid; grid-template-columns: 1fr; gap: 2px; }
  .field .cap { font-size: 10.5px; }
  input[type=text] {
    font: inherit; font-variant-numeric: tabular-nums; width: 100%; height: 25px; box-sizing: border-box; padding: 3px 6px;
    border-radius: 5px; border: 1px solid transparent; outline: none; text-align: center;
    background: var(--text-input-background-color, #f0f0f0); color: var(--text-input-foreground-color, inherit);
  }
  input[type=text]:focus { border-color: #3b82f6; }
  input[type=text].error { border-color: #e03131; }
  input::placeholder { color: inherit; opacity: 0.4; }
  label.check { display: flex; gap: 6px; align-items: center; cursor: pointer; }
  button.b {
    font: inherit; color: inherit; border-radius: 6px; border: 1px solid #8885; background: transparent; padding: 4px 9px; cursor: pointer;
  }
  button.b:hover { background: #8882; }
  button.b.primary { background: #3b82f6; border-color: #3b82f6; color: #fff; }
  .buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .wide { grid-column: 1 / -1; }
  .muted { opacity: 0.62; line-height: 1.4; }
  .note { border-radius: 6px; background: #f59f0020; padding: 5px 8px; line-height: 1.4; }
  .masters { max-height: 190px; overflow: auto; }
  .masters table { width: 100%; border-collapse: collapse; }
  .masters th { font-weight: normal; opacity: 0.62; font-size: 10.5px; padding: 0 0 2px; }
  .masters td { padding: 1px 0 1px 4px; }
  .masters td:first-child { padding-left: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 105px; }
  .masters tr.here td:first-child { font-weight: bold; }
  .masters input[type=text] { height: 21px; width: 50px; }
  summary { cursor: pointer; opacity: 0.75; }
  details[open] summary { margin-bottom: 4px; }
  [hidden] { display: none !important; }
`;

const segHTML = (id, entries) =>
  `<div class="seg" data-seg="${id}">${entries
    .map(([value, iconName, label]) => `<button data-value="${value}" title="${label}" aria-label="${label}">${ICONS[iconName]}</button>`)
    .join("")}</div>`;

class StrokesPanelElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `
      <style>${PANEL_CSS}</style>
      <div class="panel">
        <div class="header">
          <div class="title">Tracce<span id="what"></span></div>
          <button id="collapse" title="Riduci / espandi">–</button><button id="close" title="Chiudi (si riapre da View → Tracce)">×</button>
        </div>
        <div class="body">
          <div class="muted" id="hint" hidden></div>
          <div id="off" hidden><button class="b primary" id="add" style="width:100%">Dai uno spessore</button></div>
          <div id="controls" style="display:contents">
            <div class="widths">
              <div class="field"><span class="cap">Aste verticali</span><input type="text" id="w" title="Spessore in unità. Anche +10, --10, *2; ↑ ↓ cambiano di 1, con ⇧ di 10"></div>
              <div class="field"><span class="cap">Aste orizzontali</span><input type="text" id="h" title="Lascia vuoto per usare lo stesso spessore"></div>
            </div>
            <div class="row" id="row-open"><span class="cap">Posizione</span>${segHTML("posOpen", [["-1", "posLeft", "A sinistra della linea"], ["0", "posCenter", "Al centro"], ["1", "posRight", "A destra della linea"]])}</div>
            <div class="row" id="row-closed"><span class="cap">Posizione</span>${segHTML("posClosed", [["inside", "posInside", "All'interno"], ["0", "posMiddle", "Al centro"], ["outside", "posOutside", "All'esterno"]])}</div>
            <div class="row" id="row-cap-start"><span class="cap" id="cap-start">Estremità</span>${segHTML("capStart", [["butt", "butt", "Piatta"], ["square", "square", "Quadrata (sporge di mezzo spessore)"], ["round", "round", "Tonda"]])}</div>
            <div class="row" id="row-cap-end"><span class="cap">Fine</span>${segHTML("capEnd", [["butt", "butt", "Piatta"], ["square", "square", "Quadrata (sporge di mezzo spessore)"], ["round", "round", "Tonda"]])}</div>
            <label class="check" id="row-split"><input type="checkbox" id="split"> Inizio e fine diversi</label>
            <div class="row"><span class="cap">Angoli</span>${segHTML("join", [["miter", "miter", "Vivi"], ["round", "roundJoin", "Tondi"], ["bevel", "bevel", "Smussati"]])}</div>
            <label class="check" id="row-fill"><input type="checkbox" id="fill"> Riempi anche l'interno</label>
          </div>
          <details id="masters-box"><summary>Spessore in ogni master</summary><div class="masters" id="masters"></div></details>
          <div class="note" id="note" hidden></div>
          <div class="buttons" id="buttons">
            <button class="b" id="remove" title="Toglie lo spessore e lascia la linea">Togli</button>
            <button class="b" id="expand" title="Trasforma la traccia in un contorno normale, in tutti i master">Espandi</button>
          </div>
          <label class="check" id="row-new"><input type="checkbox" id="auto"> Usa per i nuovi tracciati</label>
        </div>
      </div>`;
    this.$ = (selector) => this.shadowRoot.querySelector(selector);
  }
}
if (!customElements.get(PANEL_TAG)) customElements.define(PANEL_TAG, StrokesPanelElement);

// ---------------------------------------------------------------------------
// Plugin nell'editor
// ---------------------------------------------------------------------------

class StrokesEditor {
  constructor(editor) {
    this.editor = editor;
    this.fc = editor.fontController;
    this.sc = editor.sceneController;
    this.settings = { open: true, collapsed: false, x: null, y: null, auto: true, masters: false, ...loadJSON(SETTINGS_KEY, {}) };
    this.settings.stroke = { ...DEFAULT_STROKE, ...(this.settings.stroke || {}) };
    this.split = false;

    this.panel = document.createElement(PANEL_TAG);
    this.panel.classList.add("cleanable-overlay");
    document.body.appendChild(this.panel);
    this.setupPanel();
    this.panel.hidden = !this.settings.open;
    this.placePanel();
    setTimeout(() => this.placePanel(), 800);
    window.addEventListener("resize", () => this.placePanel());

    this.installLayers();
    this.installMenu();
    this.linkOverviewWindows();
    guardExport(this.fc);
    this.ready = patchFontra(this.fc).then(
      () => this.requestDraw(),
      (error) => console.error("[Tracce]", error)
    );

    const update = () => this.scheduleUpdate();
    editor.sceneSettingsController.addKeyListener(
      ["selectedGlyph", "selectedGlyphName", "selection", "fontLocationSourceMapped", "glyphLocation", "editLayerName", "editingLayers", "positionedLines"],
      update
    );
    this.sc.addCurrentGlyphChangeListener?.(update);
    this.scheduleUpdate();
  }

  save() {
    saveJSON(SETTINGS_KEY, this.settings);
  }

  // Per il plugin Penna: gli attributi da dare a un tracciato appena iniziato
  attributesForNewContour() {
    if (!this.settings.auto) return null;
    return { [STROKE_KEY]: cleanStroke(this.settings.stroke) };
  }

  // Per il plugin Penna: l'anteprima della traccia mentre si disegna
  previewPath2d(contour, stroke) {
    const expanded = expandItems([{ contour, stroke }])?.[0];
    if (!expanded) return null;
    const Path = this.context().glyph.instance.path.constructor;
    const path = new Path();
    for (const c of expanded) path.appendUnpackedContour(c);
    const path2d = new Path2D();
    path.drawToPath2d(path2d);
    return path2d;
  }

  // --- disegno --------------------------------------------------------------------

  installLayers() {
    const layers = this.editor.visualizationLayers;
    if (!layers?.definitions) {
      console.warn("[Tracce] Livelli di disegno di Fontra non trovati.");
      return;
    }
    if (layers.definitions.some((d) => d.identifier === LAYER_SKELETON)) return;
    const editing = (context) => context.glyphsBySelectionMode?.editing || [];
    const strokedPath = (glyph) => (hasStrokes(glyph?.instance?.path) ? glyph.instance.path : null);

    // Fontra disegna in nero il contorno del glifo: con le tracce quella linea
    // sarebbe il bordo dello spessore. Qui resta la linea vera, quella dei nodi.
    for (const definition of layers.definitions) {
      if (definition.identifier !== "fontra.edit.path.stroke" && definition.identifier !== "fontra.edit.path.under.stroke") continue;
      const original = definition.draw;
      definition.draw = (args) => {
        const glyph = args.positionedGlyph?.glyph;
        if (!strokedPath(glyph)) return original(args);
        const { context, parameters } = args;
        const path2d = new Path2D();
        glyph.instance.path.drawToPath2d(path2d);
        glyph.componentsPath.drawToPath2d(path2d);
        context.lineJoin = "round";
        context.lineWidth = parameters.strokeWidth;
        context.strokeStyle = parameters.color;
        context.stroke(path2d);
      };
    }

    const outline = {
      identifier: LAYER_OUTLINE,
      name: "Bordo delle tracce",
      selectionFunc: editing,
      userSwitchable: false,
      zIndex: 480,
      screenParameters: { strokeWidth: 1 },
      colors: { color: "#0005", fill: "#0000000d" },
      colorsDarkMode: { color: "#FFF6", fill: "#ffffff14" },
      draw: ({ context, positionedGlyph, parameters }) => {
        const glyph = positionedGlyph?.glyph;
        if (!strokedPath(glyph)) return;
        context.fillStyle = parameters.fill;
        context.fill(glyph.flattenedPath2d);
        context.lineJoin = "round";
        context.lineWidth = parameters.strokeWidth;
        context.strokeStyle = parameters.color;
        context.stroke(glyph.flattenedPath2d);
      },
    };
    const skeleton = {
      identifier: LAYER_SKELETON,
      name: "Linea delle tracce",
      selectionFunc: editing,
      userSwitchable: false,
      zIndex: 505,
      screenParameters: { strokeWidth: 1.5 },
      colors: { color: "#2563eb" },
      colorsDarkMode: { color: "#74a9ff" },
      draw: ({ context, positionedGlyph, parameters }) => {
        const path = strokedPath(positionedGlyph?.glyph);
        if (!path) return;
        context.lineJoin = "round";
        context.lineWidth = parameters.strokeWidth;
        context.strokeStyle = parameters.color;
        for (let ci = 0; ci < path.contourInfo.length; ci++) {
          if (!strokeOfContour(path, ci)) continue;
          const path2d = new Path2D();
          path.drawContourToPath2d(path2d, ci);
          context.stroke(path2d);
        }
      },
    };
    // prima dei nodi, che devono restare sopra
    const index = layers.definitions.findIndex((d) => (d.zIndex ?? 0) >= 500);
    const at = index < 0 ? layers.definitions.length : index;
    layers.definitions.splice(at, 0, outline);
    const strokeIndex = layers.definitions.findIndex((d) => d.identifier === "fontra.edit.path.stroke");
    layers.definitions.splice(strokeIndex < 0 ? layers.definitions.length : strokeIndex + 1, 0, skeleton);
    layers.visibleLayerIds = new Set([...layers.visibleLayerIds, LAYER_OUTLINE, LAYER_SKELETON]);
  }

  requestDraw() {
    try {
      this.editor.visualizationLayers?.requestUpdate?.();
      this.editor.canvasController?.requestUpdate?.();
    } catch (error) {
      // ignora
    }
  }

  // --- pannello -------------------------------------------------------------------

  installMenu() {
    const original = this.editor.getViewMenuItems;
    if (typeof original !== "function") return;
    const plugin = this;
    this.editor.getViewMenuItems = (...args) => [
      ...(original.apply(this.editor, args) || []),
      { title: "-" },
      {
        title: "Tracce",
        get checked() {
          return !plugin.panel.hidden;
        },
        enabled: () => true,
        callback: () => plugin.togglePanel(),
      },
    ];
  }

  togglePanel(open = this.panel.hidden) {
    this.panel.hidden = !open;
    this.settings.open = open;
    this.save();
    this.placePanel();
    this.scheduleUpdate();
  }

  placePanel() {
    const box = this.panel.$(".panel");
    const canvas = this.editor.canvasController?.canvas?.getBoundingClientRect();
    const x = this.settings.x ?? (canvas?.width ? canvas.right - 252 - 60 : window.innerWidth - 640);
    const y = this.settings.y ?? (canvas?.width ? canvas.top + 12 : 90);
    box.style.left = `${Math.max(0, Math.min(x, window.innerWidth - 120))}px`;
    box.style.top = `${Math.max(30, Math.min(y, window.innerHeight - 60))}px`;
    box.classList.toggle("collapsed", !!this.settings.collapsed);
    this.panel.$("#collapse").textContent = this.settings.collapsed ? "+" : "–";
  }

  setupPanel() {
    const $ = this.panel.$;
    const header = $(".header");
    let start = null;
    header.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button")) return;
      const box = $(".panel").getBoundingClientRect();
      start = { x: event.clientX - box.left, y: event.clientY - box.top };
      header.setPointerCapture(event.pointerId);
    });
    header.addEventListener("pointermove", (event) => {
      if (!start) return;
      this.settings.x = event.clientX - start.x;
      this.settings.y = event.clientY - start.y;
      this.placePanel();
    });
    const end = () => {
      if (start) this.save();
      start = null;
    };
    header.addEventListener("pointerup", end);
    header.addEventListener("pointercancel", end);
    $("#close").addEventListener("click", () => this.togglePanel(false));
    $("#collapse").addEventListener("click", () => {
      this.settings.collapsed = !this.settings.collapsed;
      this.save();
      this.placePanel();
    });
    $("#add").addEventListener("click", () => this.addStroke());
    $("#remove").addEventListener("click", () => this.removeStroke());
    $("#expand").addEventListener("click", () => this.expandSelection());
    $("#auto").addEventListener("change", () => {
      this.settings.auto = $("#auto").checked;
      this.save();
      this.update();
    });
    $("#split").addEventListener("change", () => {
      this.split = $("#split").checked;
      if (!this.split) this.change({ capEnd: this.state?.stroke?.capStart || "butt" }, "Estremità della traccia", true);
      this.update();
    });
    $("#fill").addEventListener("change", () => this.change({ fill: $("#fill").checked }, "Riempimento della traccia", true));
    $("#masters-box").addEventListener("toggle", () => {
      this.settings.masters = $("#masters-box").open;
      this.save();
      this.update();
    });
    for (const seg of this.panel.shadowRoot.querySelectorAll(".seg")) {
      seg.addEventListener("click", (event) => {
        const button = event.target.closest("button");
        if (button) this.chooseSegment(seg.dataset.seg, button.dataset.value);
      });
    }
    this.setupInput($("#w"), (text) => this.commitWidth("w", text));
    this.setupInput($("#h"), (text) => this.commitWidth("h", text));

    // cliccando sul disegno si conferma il numero scritto, prima che cambi la selezione
    window.addEventListener(
      "pointerdown",
      (event) => {
        const active = this.panel.shadowRoot.activeElement;
        if (active?.tagName === "INPUT" && !event.composedPath().includes(this.panel)) active.blur();
      },
      true
    );
  }

  setupInput(input, commit) {
    let queue = Promise.resolve();
    const run = (text) => {
      queue = queue.then(() => commit(text)).then(
        (ok) => {
          input.classList.toggle("error", ok === false);
          if (ok === false) setTimeout(() => input.classList.remove("error"), 1500);
          this.scheduleUpdate();
        },
        (error) => console.error("[Tracce]", error)
      );
      return queue;
    };
    input.addEventListener("focus", () => {
      input.dataset.original = input.value;
      input.select();
    });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation(); // le scorciatoie di Fontra non devono scattare
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
        this.focusCanvas();
      } else if (event.key === "Escape") {
        input.value = input.dataset.original ?? "";
        input.blur();
        this.focusCanvas();
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        run(event.key === "ArrowUp" ? `+${step}` : `--${step}`).then(async () => {
          await this.update();
          input.dataset.original = input.value;
          input.select();
        });
      }
    });
    input.addEventListener("blur", () => {
      if (input.value !== (input.dataset.original ?? "")) run(input.value);
      input.dataset.original = input.value;
    });
  }

  focusCanvas() {
    this.editor.canvasController?.canvas?.focus?.();
  }

  // --- stato ----------------------------------------------------------------------

  // I tracciati selezionati (almeno un nodo selezionato)
  context() {
    const positioned = this.sc.sceneModel.getSelectedPositionedGlyph();
    const glyph = positioned?.glyph;
    const editing = !!this.sc.sceneModel.selectedGlyph?.isEditing;
    if (!glyph || !editing) return { glyph, contours: [] };
    const path = glyph.instance.path;
    const contours = new Set();
    for (const i of selectedPoints(this.sc.selection)) {
      if (i < path.pointTypes.length) contours.add(path.getContourAndPointIndex(i)[0]);
    }
    return { glyph, path, contours: [...contours].sort((a, b) => a - b) };
  }

  scheduleUpdate() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.update().catch((error) => console.error("[Tracce]", error));
    });
  }

  async update() {
    if (this.panel.hidden) return;
    const $ = this.panel.$;
    const { glyph, path, contours } = this.context();
    const strokes = contours.map((ci) => strokeOfContour(path, ci)).filter((s) => s);
    const selecting = contours.length > 0;
    const stroke = selecting ? strokes[0] || null : this.settings.stroke;
    const closed = selecting && contours.every((ci) => path.contourInfo[ci].isClosed);
    const open = selecting ? contours.some((ci) => !path.contourInfo[ci].isClosed) : true;
    this.state = { selecting, stroke, closed, contours };

    $("#what").textContent = selecting ? (contours.length > 1 ? plural(contours.length, "tracciato", "tracciati") : "") : "nuovi tracciati";
    $("#hint").hidden = selecting;
    $("#hint").textContent = this.settings.auto
      ? "Valori per i prossimi tracciati fatti con lo strumento Penna. Seleziona un nodo per cambiare un tracciato."
      : "Seleziona un nodo di un tracciato per dargli uno spessore.";
    $("#off").hidden = !selecting || !!stroke;
    $("#controls").hidden = !stroke;
    $("#controls").style.display = stroke ? "contents" : "none";
    $("#buttons").hidden = !selecting || !stroke;
    $("#row-new").hidden = selecting;
    $("#auto").checked = !!this.settings.auto;
    $("#note").hidden = !this.message;
    $("#note").textContent = this.message || "";

    if (stroke) {
      const mixed = (key) => new Set(strokes.map((s) => s[key] ?? null)).size > 1;
      this.setValue($("#w"), mixed("w") ? "" : fmt(stroke.w), mixed("w") ? "diversi" : "");
      this.setValue($("#h"), mixed("h") ? "" : fmt(stroke.h), mixed("h") ? "diversi" : fmt(stroke.w));
      $("#row-open").hidden = !open;
      $("#row-closed").hidden = !closed;
      if (open && selecting && !contours.every((ci) => !path.contourInfo[ci].isClosed)) $("#row-closed").hidden = true;
      const pos = stroke.pos || 0;
      this.mark("posOpen", String(pos));
      this.mark("posClosed", pos === 0 ? "0" : closed ? (this.insidePosition(path, contours[0]) === pos ? "inside" : "outside") : "");
      const capEnd = stroke.capEnd || stroke.capStart || "butt";
      const split = this.split || (stroke.capStart || "butt") !== capEnd;
      $("#row-cap-start").hidden = !open;
      $("#row-cap-end").hidden = !open || !split;
      $("#row-split").hidden = !open;
      $("#split").checked = split;
      $("#cap-start").textContent = split ? "Inizio" : "Estremità";
      this.mark("capStart", stroke.capStart || "butt");
      this.mark("capEnd", capEnd);
      this.mark("join", stroke.join || "miter");
      $("#row-fill").hidden = !closed;
      $("#fill").checked = !!stroke.fill;
    }
    await this.updateMasters(glyph, contours, selecting && !!stroke);
  }

  setValue(input, value, placeholder) {
    if (this.panel.shadowRoot.activeElement !== input || input.value === input.dataset.original) input.value = value;
    if (this.panel.shadowRoot.activeElement !== input) input.dataset.original = value;
    input.placeholder = placeholder;
  }

  mark(seg, value) {
    for (const button of this.panel.shadowRoot.querySelectorAll(`[data-seg="${seg}"] button`)) {
      button.classList.toggle("on", button.dataset.value === value);
    }
  }

  // Da che parte è l'interno: a sinistra se il contorno gira in senso antiorario
  insidePosition(path, ci) {
    const variant = prepareVariant(path.getUnpackedContour(ci), { w: 1 });
    return variant && segmentsArea(variant) < 0 ? 1 : -1;
  }

  async updateMasters(glyph, contours, show) {
    const $ = this.panel.$;
    const box = $("#masters-box");
    const token = (this.mastersToken = (this.mastersToken || 0) + 1);
    if (!show || !glyph) {
      box.hidden = true;
      return;
    }
    const varGlyph = await this.fc.getGlyph(glyph.name);
    const masters = varGlyph ? await mastersOfGlyph(this.fc, varGlyph) : [];
    if (token !== this.mastersToken) return;
    box.hidden = masters.length < 2;
    if (box.hidden) return;
    if (box.open !== !!this.settings.masters) box.open = !!this.settings.masters;
    if (!box.open) return;
    const ci = contours[0];
    const rows = masters.map((m) => {
      const path = varGlyph.glyph.layers[m.layerName].glyph.path;
      return { ...m, stroke: strokeOfContour(path, ci), here: glyph.layerName === m.layerName };
    });
    const root = $("#masters");
    const signature = `${glyph.name}|${ci}|${masters.map((m) => m.layerName).join("|")}`;
    if (root.dataset.signature !== signature) {
      root.dataset.signature = signature;
      root.innerHTML =
        `<table><tr><th></th><th>vert.</th><th>orizz.</th></tr>` +
        rows
          .map(
            (r) =>
              `<tr data-layer="${escapeHTML(r.layerName)}"><td title="${escapeHTML(r.name)}">${escapeHTML(r.name)}</td>` +
              `<td><input type="text" data-key="w" aria-label="Spessore verticale in ${escapeHTML(r.name)}"></td>` +
              `<td><input type="text" data-key="h" aria-label="Spessore orizzontale in ${escapeHTML(r.name)}"></td></tr>`
          )
          .join("") +
        `</table>`;
      for (const input of root.querySelectorAll("input")) {
        const layerName = input.closest("tr").dataset.layer;
        this.setupInput(input, (text) => this.commitWidth(input.dataset.key, text, [layerName]));
      }
    }
    root.querySelectorAll("tr[data-layer]").forEach((tr, i) => {
      const r = rows[i];
      tr.classList.toggle("here", r.here);
      const [w, h] = tr.querySelectorAll("input");
      this.setValue(w, fmt(r.stroke?.w), "–");
      this.setValue(h, fmt(r.stroke?.h), r.stroke ? fmt(r.stroke.w) : "–");
    });
  }

  // --- modifiche ------------------------------------------------------------------

  chooseSegment(seg, value) {
    if (seg === "posOpen") return this.change({ pos: Number(value) }, "Posizione della traccia", true);
    if (seg === "posClosed") {
      return this.change(
        (stroke, path, ci) => {
          if (value === "0") return { pos: 0 };
          const inside = this.insidePosition(path, ci);
          return { pos: value === "inside" ? inside : -inside };
        },
        "Posizione della traccia",
        true
      );
    }
    if (seg === "capStart") {
      const split = this.panel.$("#split").checked;
      return this.change(split ? { capStart: value } : { capStart: value, capEnd: value }, "Estremità della traccia", true);
    }
    if (seg === "capEnd") return this.change({ capEnd: value }, "Estremità della traccia", true);
    if (seg === "join") return this.change({ join: value }, "Angoli della traccia", true);
  }

  async commitWidth(key, text, layerNames = null) {
    const { selecting } = this.state || {};
    const next = (stroke) => {
      const empty = !String(text).trim();
      if (key === "h" && empty) return { h: null };
      const value = evaluateInput(text, key === "h" ? stroke.h ?? stroke.w : stroke.w);
      if (value === null || value < 0) return null;
      return { [key]: Math.round(value * 10) / 10 };
    };
    if (!next(this.state?.stroke || this.settings.stroke)) return false;
    if (!selecting) {
      this.settings.stroke = cleanStroke({ ...this.settings.stroke, ...next(this.settings.stroke) });
      this.save();
      return true;
    }
    await this.change((stroke) => next(stroke) || {}, key === "w" ? "Spessore verticale" : "Spessore orizzontale", layerNames || false);
    return true;
  }

  // where: true = tutti i master, false = i master in modifica, oppure i livelli
  async change(updates, label, where) {
    const { selecting, contours } = this.state || {};
    if (!selecting) {
      const values = typeof updates === "function" ? {} : updates;
      this.settings.stroke = cleanStroke({ ...this.settings.stroke, ...values });
      this.save();
      this.update();
      return;
    }
    await this.edit(contours, label, where, (path, ci) => {
      const stroke = strokeOfContour(path, ci);
      if (!stroke) return;
      const values = typeof updates === "function" ? updates(stroke, path, ci) : updates;
      setContourStroke(path, ci, cleanStroke({ ...stroke, ...values }));
    });
  }

  async edit(contours, label, where, editContour) {
    const { glyph } = this.context();
    if (!glyph) return;
    this.message = "";
    const varGlyph = await this.fc.getGlyph(glyph.name);
    const masters = (await mastersOfGlyph(this.fc, varGlyph)).map((m) => m.layerName);
    const count = glyph.instance.path.contourInfo.length;
    await this.sc.editGlyphAndRecordChanges(
      (editable) => {
        const editing = Object.keys(this.sc.getEditingLayerFromGlyphLayers(editable.layers));
        const names = Array.isArray(where) ? where : where ? [...new Set([...editing, ...masters])] : editing;
        for (const layerName of names) {
          const path = editable.layers[layerName]?.glyph.path;
          // un livello con altri contorni non corrisponde: si lascia com'è
          if (!path || (path.contourInfo.length !== count && !editing.includes(layerName))) continue;
          for (const ci of contours) if (ci < path.contourInfo.length) editContour(path, ci, layerName);
        }
        return label;
      },
      this,
      true
    );
    this.scheduleUpdate();
  }

  async addStroke() {
    const { contours } = this.context();
    if (!contours.length) return;
    const base = cleanStroke(this.settings.stroke);
    await this.edit(contours, "Dai uno spessore", true, (path, ci) => {
      if (!strokeOfContour(path, ci)) setContourStroke(path, ci, base);
    });
  }

  async removeStroke() {
    const { contours } = this.context();
    if (contours.length) await this.edit(contours, "Togli lo spessore", true, (path, ci) => setContourStroke(path, ci, null));
  }

  // La traccia diventa un contorno normale, in tutti i master insieme
  async expandSelection() {
    const { glyph, path, contours } = this.context();
    const indices = contours.filter((ci) => strokeOfContour(path, ci));
    if (!indices.length) return;
    const varGlyph = await this.fc.getGlyph(glyph.name);
    const masters = await mastersOfGlyph(this.fc, varGlyph);
    const names = [...new Set([glyph.layerName, ...masters.map((m) => m.layerName)])].filter((n) => varGlyph.glyph.layers[n]);
    const { plan, compatible } = planExpansion(names.map((n) => varGlyph.glyph.layers[n].glyph.path), indices);
    let selection = null;
    await this.sc.editGlyphAndRecordChanges(
      (editable) => {
        names.forEach((name, li) => {
          const target = editable.layers[name].glyph.path;
          const added = new Set();
          for (const ci of [...indices].reverse()) {
            const contoursNew = plan.get(ci)?.[li];
            if (!contoursNew) continue;
            target.deleteContour(ci);
            [...contoursNew].reverse().forEach((c) => target.insertUnpackedContour(ci, stripAttributes(c)));
          }
          if (target.pointAttributes && !target.pointAttributes.some((a) => a)) target.pointAttributes = null;
          if (name !== glyph.layerName) return;
          let shift = 0;
          for (const ci of indices) {
            const n = plan.get(ci)?.[li]?.length ?? 1;
            for (let k = 0; k < n; k++) {
              const [a, b] = contourRange(target, ci + shift + k);
              for (let i = a; i <= b; i++) if (!(target.pointTypes[i] & 0x07)) added.add(`point/${i}`);
            }
            shift += n - 1;
          }
          selection = added;
        });
        if (selection) this.sc.selection = selection;
        return "Espandi traccia";
      },
      this,
      true
    );
    this.message = compatible ? "" : "I master di questo glifo non avevano gli stessi punti: ho espanso ogni master per conto suo.";
    this.scheduleUpdate();
  }

  // --- panoramica -------------------------------------------------------------------

  // Fontra carica i plugin solo nell'editor: il modulo si installa anche nella
  // panoramica che ha aperto l'editor (o che si apre dal menu Font).
  linkOverviewWindows() {
    this.overviewWindows = new Set();
    try {
      if (window.opener) this.overviewWindows.add(window.opener);
    } catch (error) {
      // finestra di un altro sito: ignorata
    }
    const originalOpen = window.open;
    const windows = this.overviewWindows;
    const plugin = this;
    window.open = function (...args) {
      const opened = originalOpen.apply(this, args);
      if (opened && /fontoverview/.test(`${args[0] ?? ""} ${args[1] ?? ""}`)) {
        windows.add(opened);
        setTimeout(() => plugin.installInOverviews(), 500);
      }
      return opened;
    };
    this.installInOverviews();
    setInterval(() => this.installInOverviews(), OVERVIEW_POLL_MS);
  }

  installInOverviews() {
    const project = new URL(window.location.href).searchParams.get("project");
    for (const win of this.overviewWindows) {
      try {
        if (!win || win.closed) {
          this.overviewWindows.delete(win);
          continue;
        }
        if (win[OVERVIEW_KEY] || !win.fontOverviewController) continue;
        if (new URL(win.location.href).searchParams.get("project") !== project) continue;
        win[OVERVIEW_KEY] = "loading";
        const script = win.document.createElement("script");
        script.type = "module";
        script.textContent =
          `import(${JSON.stringify(import.meta.url)})` +
          `.then((m) => m.startOverview(window.fontOverviewController))` +
          `.catch((e) => console.error("[Tracce]", e));`;
        win.document.head.appendChild(script);
      } catch (error) {
        // finestra non raggiungibile
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Panoramica: espandere tutte le tracce del font prima dell'export
// ---------------------------------------------------------------------------

function pathToPlain(path) {
  return {
    coordinates: [...(path?.coordinates || [])],
    pointTypes: [...(path?.pointTypes || [])],
    contourInfo: (path?.contourInfo || []).map((c) => ({ endPoint: c.endPoint, isClosed: !!c.isClosed })),
    pointAttributes: path?.pointAttributes ? JSON.parse(JSON.stringify([...path.pointAttributes])) : null,
  };
}

// Cosa cambia espandendo tutto il font: { change, rollbackChange, glyphs, broken }
async function planFont(fc, onProgress) {
  const forward = [];
  const backward = [];
  const glyphs = [];
  const broken = [];
  const names = Object.keys(fc.glyphMap || {});
  for (const [index, name] of names.entries()) {
    if (index % 25 === 0) {
      onProgress?.(index, names.length);
      await sleep(0);
    }
    const varGlyph = await fc.getGlyph(name);
    if (!glyphHasStrokes(varGlyph)) continue;
    const masters = (await mastersOfGlyph(fc, varGlyph)).map((m) => m.layerName);
    const others = Object.keys(varGlyph.glyph.layers).filter(
      (n) => !masters.includes(n) && hasStrokes(varGlyph.glyph.layers[n].glyph.path)
    );
    let compatible = true;
    let count = 0;
    for (const group of [masters, ...others.map((n) => [n])]) {
      const paths = group.map((n) => varGlyph.glyph.layers[n].glyph.path);
      const total = Math.max(0, ...paths.map((p) => p.contourInfo.length));
      const indices = Array.from({ length: total }, (_, ci) => ci).filter((ci) => paths.some((p) => strokeOfContour(p, ci)));
      if (!indices.length) continue;
      const result = planExpansion(paths, indices);
      compatible = compatible && result.compatible;
      if (group === masters) count = indices.length;
      group.forEach((layerName, li) => {
        const old = paths[li];
        const next = new old.constructor();
        for (let ci = 0; ci < old.contourInfo.length; ci++) {
          const contours = result.plan.get(ci)?.[li];
          for (const c of contours ? contours.map(stripAttributes) : [old.getUnpackedContour(ci)]) next.appendUnpackedContour(c);
        }
        const p = ["glyphs", name, "layers", layerName, "glyph"];
        forward.push({ p, f: "=", a: ["path", pathToPlain(next)] });
        backward.unshift({ p, f: "=", a: ["path", pathToPlain(old)] });
      });
    }
    glyphs.push({ name, count });
    if (!compatible) broken.push(name);
  }
  onProgress?.(names.length, names.length);
  return { change: { c: forward, [META]: true }, rollbackChange: { c: backward, [META]: true }, glyphs, broken };
}

const glyphsOfChange = (change) => new Set((change.c || []).map((c) => c.p[1]));

// Il server di Fontra tiene in memoria 128 glifi per volta: a blocchi
async function postChunked(fc, change, label) {
  let chunk = [];
  let names = new Set();
  const send = async () => {
    if (chunk.length) await fc.postChange({ c: chunk, [META]: true }, { c: [] }, label);
    chunk = [];
    names = new Set();
  };
  for (const sub of change.c) {
    if (!names.has(sub.p[1]) && names.size >= GLYPHS_PER_CHUNK) await send();
    names.add(sub.p[1]);
    chunk.push(sub);
  }
  await send();
}

const DIALOG_CSS = `
  :host { all: initial; }
  .overlay {
    position: fixed; inset: 0; z-index: 1000; background: #0006; display: flex; align-items: center; justify-content: center;
    font-family: fontra-ui-regular, -apple-system, system-ui, sans-serif; font-size: 12.5px;
  }
  .box {
    background: var(--ui-element-background-color, #fff); color: var(--ui-element-foreground-color, #222);
    border-radius: 10px; box-shadow: 0 10px 40px #0006; width: min(520px, 94vw); max-height: 84vh; display: flex; flex-direction: column;
  }
  h2 { font-size: 14px; margin: 0; padding: 14px 18px 2px; }
  .content { padding: 4px 18px 10px; overflow: auto; line-height: 1.5; }
  .names { line-height: 1.8; }
  .names span { background: #8882; border-radius: 4px; padding: 1px 6px; margin-right: 3px; white-space: nowrap; }
  .note { border-radius: 6px; background: #f59f0020; padding: 7px 10px; margin: 8px 0; }
  label { display: flex; gap: 7px; align-items: baseline; cursor: pointer; }
  .foot { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 18px 14px; border-top: 1px solid #8883; }
  button { font: inherit; color: inherit; border-radius: 6px; border: 1px solid #8885; background: transparent; padding: 4px 12px; cursor: pointer; }
  button.primary { background: #3b82f6; border-color: #3b82f6; color: #fff; }
  button:disabled { opacity: 0.4; cursor: default; }
`;

class StrokesDialogElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `
      <style>${DIALOG_CSS}</style>
      <div class="overlay"><div class="box" role="dialog" aria-label="Espandi le tracce del font">
        <h2>Espandi le tracce del font</h2>
        <div class="content" id="content"></div>
        <div class="foot"><button id="cancel">Chiudi</button><button class="primary" id="apply" disabled>Espandi</button></div>
      </div></div>`;
    this.$ = (selector) => this.shadowRoot.querySelector(selector);
  }
}
if (!customElements.get(DIALOG_TAG)) customElements.define(DIALOG_TAG, StrokesDialogElement);

class StrokesOverview {
  constructor(controller) {
    this.controller = controller;
    this.fc = controller.fontController;
    guardExport(this.fc);
    this.ready = patchFontra(this.fc);
    this.addMenu();
    this.installChunkedUndo();
  }

  async addMenu() {
    for (let i = 0; i < 100; i++) {
      const menuBar = document.querySelector(".top-bar-container menu-bar") || document.querySelector("menu-bar");
      const fileMenu = menuBar?.items?.[1]; // il primo menu è "Fontra", il secondo "File"
      if (fileMenu) {
        const original = fileMenu.getItems;
        fileMenu.getItems = () => [
          ...(original?.() || []),
          { title: "-" },
          { title: MENU_EXPAND_FONT, enabled: () => !this.fc.readOnly, callback: () => this.openDialog() },
        ];
        return;
      }
      await sleep(200);
    }
    console.warn("[Tracce] Menu File non trovato.");
  }

  async openDialog() {
    const element = document.createElement(DIALOG_TAG);
    document.body.appendChild(element);
    const $ = element.$;
    const onKey = (event) => {
      if (event.key === "Escape") close();
    };
    const close = () => {
      window.removeEventListener("keydown", onKey, true);
      element.remove();
    };
    window.addEventListener("keydown", onKey, true);
    $("#cancel").addEventListener("click", close);
    $("#content").textContent = "Cerco le tracce…";
    const plan = await planFont(this.fc, (done, total) => {
      $("#content").textContent = `Cerco le tracce… ${done} / ${total} glifi`;
    });
    if (!plan.glyphs.length) {
      $("#content").innerHTML = `<p>In questo font non ci sono tracce: non c'è niente da espandere.</p>`;
      return;
    }
    const fileName = decodeURIComponent(new URL(window.location.href).searchParams.get("project") || "").split("/").pop();
    const names = (list) => `<p class="names">${list.map((n) => `<span>${escapeHTML(n)}</span>`).join(" ")}</p>`;
    $("#content").innerHTML =
      `<p>Le tracce di <b>${plural(plan.glyphs.length, "glifo", "glifi")}</b> diventano contorni pieni in tutti i master, con gli stessi punti. ` +
      `Le linee non saranno più modificabili come tracce: per questo si fa su una copia, appena prima dell'export.</p>` +
      names(plan.glyphs.map((g) => g.name)) +
      (plan.broken.length
        ? `<div class="note">In ${plural(plan.broken.length, "glifo", "glifi")} i master non hanno gli stessi punti già adesso: verranno espansi, ma il font variabile non li potrà interpolare. Sistemali prima.${names(plan.broken)}</div>`
        : "") +
      `<div class="note"><label><input type="checkbox" id="is-copy"><span>Sto lavorando su una <b>copia</b> del font${
        fileName ? ` (adesso è aperto «${escapeHTML(fileName)}»)` : ""
      }.</span></label></div>`;
    $("#is-copy").addEventListener("change", () => ($("#apply").disabled = !$("#is-copy").checked));
    $("#apply").addEventListener("click", async () => {
      $("#apply").disabled = true;
      try {
        await this.post(plan);
        $("#content").innerHTML =
          `<p>Fatto: ${plural(plan.glyphs.length, "glifo espanso", "glifi espansi")}. Si annulla con ⌘Z.</p>` +
          `<p>Adesso puoi usare <b>Prepara per l'export</b> per unire le sovrapposizioni.</p>`;
      } catch (error) {
        console.error("[Tracce]", error);
        $("#content").textContent = `Non è stato possibile espandere: ${error?.message || error}`;
      }
    });
  }

  async post({ change, rollbackChange }) {
    const label = "Espandi le tracce";
    await this.fc.applyChange(change);
    const controller = this.controller;
    if (glyphsOfChange(change).size <= GLYPHS_PER_CHUNK && typeof controller.postChange === "function") {
      await controller.postChange({ change, rollbackChange }, label);
    } else {
      controller.undoStack?.pushUndoRecord({ change, rollbackChange, info: { label } });
      await postChunked(this.fc, change, label);
    }
  }

  // ⌘Z delle modifiche grandi: anche l'annullamento parte a blocchi
  installChunkedUndo() {
    const controller = this.controller;
    const original = controller.doUndoRedo;
    if (typeof original !== "function" || !controller.undoStack) return;
    controller.doUndoRedo = async (isRedo) => {
      const top = controller.undoStack.getTopUndoRedoRecord(isRedo);
      if (!top?.change?.[META] || glyphsOfChange(top.change).size <= GLYPHS_PER_CHUNK) return original.call(controller, isRedo);
      const record = controller.undoStack.popUndoRedoRecord(isRedo);
      const change = isRedo ? record.change : record.rollbackChange;
      await this.fc.applyChange(change);
      await postChunked(this.fc, change, record.info.label);
    };
  }
}

// ---------------------------------------------------------------------------
// L'export di Fontra non conosce le tracce: le esporterebbe come linee aperte o
// come forme piene. Se ce ne sono ancora, si avvisa prima di esportare.
// ---------------------------------------------------------------------------

async function glyphsWithStrokes(fc) {
  const names = [];
  for (const name of Object.keys(fc.glyphMap || {})) {
    if (glyphHasStrokes(await fc.getGlyph(name))) names.push(name);
  }
  return names;
}

function guardExport(fc) {
  if (fc.__strokesExportGuard || typeof fc.exportAs !== "function") return;
  fc.__strokesExportGuard = true;
  const original = fc.exportAs;
  fc.exportAs = async function (options) {
    if (options?.format !== "fontra") {
      const names = await glyphsWithStrokes(fc);
      if (names.length && !(await confirmExport(names))) return;
    }
    return await original.call(this, options);
  };
}

function confirmExport(names) {
  return new Promise((resolve) => {
    const element = document.createElement(DIALOG_TAG);
    document.body.appendChild(element);
    const $ = element.$;
    const done = (value) => {
      window.removeEventListener("keydown", onKey, true);
      element.remove();
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === "Escape") done(false);
    };
    window.addEventListener("keydown", onKey, true);
    $("h2").textContent = "Ci sono tracce da espandere";
    const shown = names.slice(0, 60);
    $("#content").innerHTML =
      `<p>${plural(names.length, "glifo ha", "glifi hanno")} ancora tracce con uno spessore. Esportando adesso lo spessore si perde e questi glifi vengono sbagliati:</p>` +
      `<p class="names">${shown.map((n) => `<span>${escapeHTML(n)}</span>`).join(" ")}${names.length > shown.length ? ` … e altri ${names.length - shown.length}` : ""}</p>` +
      `<p>Prima esporta una copia <b>.fontra</b>, aprila e, nella panoramica, usa <b>File → ${escapeHTML(MENU_EXPAND_FONT)}</b></p>`;
    $("#cancel").textContent = "Annulla";
    $("#cancel").addEventListener("click", () => done(false));
    $("#apply").textContent = "Esporta lo stesso";
    $("#apply").classList.remove("primary");
    $("#apply").disabled = false;
    $("#apply").addEventListener("click", () => done(true));
  });
}

// ---------------------------------------------------------------------------
// Avvio
// ---------------------------------------------------------------------------

export function start(editor, pluginPath) {
  if (editor[EDITOR_KEY]) return;
  editor[EDITOR_KEY] = new StrokesEditor(editor);
}

export function startOverview(controller) {
  if (!controller || window[OVERVIEW_KEY] === true) return;
  window[OVERVIEW_KEY] = true;
  controller[OVERVIEW_KEY] = new StrokesOverview(controller);
}

// Per i test
export { expandContours, expandPath, planFont, planExpansion, strokeOfContour, setContourStroke, transformStroke, STROKE_KEY };
