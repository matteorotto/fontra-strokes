# Tracce — plugin per Fontra

Dà uno spessore ai tracciati, come in Illustrator e in Glyphs. Disegni una linea, le dai uno spessore, e la linea resta modificabile: sposti un nodo e lo spessore lo segue.

## Come si usa

1. Disegna un tracciato, aperto o chiuso (meglio con il plugin **Penna**).
2. Seleziona almeno un nodo. Nel pannello **Tracce** premi **Dai uno spessore**.
3. Cambia i valori. Il pannello si chiude con × e si riapre da **View → Tracce**.

Se non è selezionato niente, il pannello mostra i valori per i **nuovi tracciati**: con **Usa per i nuovi tracciati** acceso, quello che disegni con il plugin Penna nasce già con quello spessore.

| Controllo | Cosa fa |
|---|---|
| **Aste verticali** | Lo spessore, in unità. Accetta anche `60*2`, `+10`, `--10`, `*2`; ↑ ↓ cambiano di 1, con ⇧ di 10 |
| **Aste orizzontali** | Uno spessore diverso per i tratti orizzontali. Vuoto = uguale a quello verticale. Curve e diagonali passano gradualmente da uno all'altro |
| **Posizione** | Tracciati aperti: a sinistra, al centro o a destra della linea, nella direzione in cui l'hai disegnata. Tracciati chiusi: interno, centro, esterno |
| **Estremità** | Piatta, quadrata, tonda. **Inizio e fine diversi** le separa |
| **Angoli** | Vivi, tondi, smussati |
| **Riempi anche l'interno** | Solo per i tracciati chiusi |
| **Spessore in ogni master** | Una tabella per vedere e cambiare lo spessore di tutti i master senza spostarti |
| **Togli** | Toglie lo spessore e lascia la linea |
| **Espandi** | Trasforma la traccia in un contorno normale, in tutti i master |

Tutto si annulla con ⌘Z.

## Più master

- Lo **spessore** cambia solo nei master in modifica, così ogni master ha il suo.
- **Posizione, estremità, angoli, riempimento**, e i comandi **Dai uno spessore**, **Togli** ed **Espandi**, valgono per tutti i master: devono essere uguali perché il font si interpoli.
- Nelle posizioni intermedie lo spessore si interpola.

## Esportare il font

L'export di Fontra non conosce le tracce. Prima vanno trasformate in contorni, su una copia:

1. **File → Esporta come → .fontra**, poi apri la copia.
2. Apri un glifo dalla panoramica (serve a caricare il plugin), poi nella panoramica scegli **File → Espandi le tracce del font…**
3. Se vuoi unire le sovrapposizioni, usa **Prepara per l'export**.
4. Esporta in .otf.

Se esporti con tracce non ancora espanse, il plugin ti avvisa.

L'espansione crea gli stessi punti in tutti i master, quindi il font variabile resta compatibile, purché le linee di partenza abbiano gli stessi nodi.

## Da sapere

- Lo spessore si salva nel formato **.fontra**. In .designspace e .ufo si perde.
- Se una curva è più stretta dello spessore, all'interno il contorno può sovrapporsi a se stesso. Il pieno è giusto; per pulirlo si usa Prepara per l'export.
- Scalando i nodi con il pannello Trasformazione lo spessore non cambia. Un componente scalato, invece, scala anche lo spessore.
- Senza il plugin le tracce si vedono come semplici linee: lo spessore resta comunque nel file.
- Nella panoramica le tracce si vedono dopo aver aperto un glifo.

## Installazione

1. Crea un repository **pubblico** su GitHub, per esempio `fontra-strokes`.
2. Carica `plugin.json`, `strokes.js` e questo README nella radice.
3. Crea una release con tag `v1.0.0`.
4. In Fontra apri **Fontra → Plugin Manager**, premi **+** e scrivi `https://cdn.jsdelivr.net/gh/TUONOME/fontra-strokes@v1.0.0`.
5. Ricarica l'editor.

Provato con Fontra 2026.10.2 e 2026.12.1.
