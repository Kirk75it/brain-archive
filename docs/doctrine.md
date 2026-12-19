# Dottrina di riflessione e consolidamento

Versione: **3** (`DOCTRINE_VERSION` in `src/core/doctrine.ts` — la versione è
parte del contratto con il modello ed è testata). La v3 aggiunge la
classificazione dell'uso dei contenuti acquisiti (consultata/usata/applicata/
verificata) con riferimenti alle prove (D22); la v2 aveva introdotto
l'assimilazione dei contenuti acquisiti e il retrieval associativo
pre-riflessione (D16/D17).

Questo documento è la dottrina *umana*: cosa crede il sistema di stare facendo e
perché. I prompt effettivi sono costruiti in `src/core/doctrine.ts`
(`buildReflectMessages`, `buildConsolidateMessages`) e incorporano la versione.

## Principio

**Il modello giudica cosa è utile; il sistema orchestra e valida.**

Il pass di riflessione non è un riassuntore: decide quali frammenti del
transcript meritano di sopravvivere alla sessione, sotto quale forma epistemica
e con quali collegamenti. Il sistema, invece, non si fida mai dell'output:
lo valida, lo scrive atomicamente e lo traccia (run log, provenienza).

## Cosa conservare

- **conoscenze durature** (`knowledge`): fatti, proprietà, lezioni che restano
  valide oltre la sessione corrente;
- **esperienze significative** (`experience`): ciò che è successo e ha insegnato
  qualcosa — inclusi i tentativi falliti;
- **risultati** (`outcome`), **errori istruttivi** (`error`), **procedure**
  (`procedure`), **preferenze dell'operatore** (`preference`).

## Cosa scartare

- rumore da transcript: saluti, conferme banali, dettagli usa-e-getta;
- contenuto già presente nell'archivio (il contesto del pass elenca le memorie
  recenti per id: il modello non deve duplicare);
- qualsiasi cosa non giustificata dal transcript: il modello non inventa —
  se non c'è nulla di utile, risponde con array vuoti.

## Acquisizione selettiva e riflessione incrementale (v2)

Il transcript viaggia leggero (traiettoria, mai payload dei tool — D14). I
contenuti documentali arrivano per **acquisizione selettiva** (D16/D21): le
categorie di cattura (`file-read` e `documentation` attive di default;
`document-search` e `command-exec` opt-in; `file-modify` = marker di apply)
lasciano un estratto limitato in `acquired_content` — il contenuto è
deduplicato GLOBALE per hash mentre la provenienza vive in `acquired_source`
(una riga per fonte/sessione/posizione, D19). Il filtro segreti scarta gli
estratti con credenziali note prima della persistenza (best-effort: non è
protezione completa — vedi README «Privacy e provider»).

Il pass di riflessione (D17) riceve tre ingredienti, oltre al transcript:

- **solo il contenuto nuovo** della sessione (finestra incrementale + coda di
  contesto recente), non l'integrale;
- il **sottografo associativo** recuperato con FTS5+grafo dalla query dei
  messaggi utente (progetto = boost soft, mai esclusione): se una conoscenza
  correla già copre ciò che stai per proporre, proponi al più un arco;
- gli **estratti acquisiti** non ancora assimilati, come materia prima.

Regole di assimilazione degli estratti:

- sono materia prima da assimilare, **non da copiare**: sintesi autocontenute
  che citano la fonte (`source_ref`) nel content o nei tags;
- `read` = contenuto solo letto → `observed`/`inferred`;
- `applied` = contenuto effettivamente applicato → stato epistemico più forte
  (es. `verified`) solo se il transcript mostra l'applicazione o una verifica;
- negli estratti possono capitare credenziali o dati sensibili: ignorare quei
  frammenti e non proporli come memorie.

Il progresso è **persistito** (`reflect_checkpoints`: `processed_count` +
`acquisition_seq`, avanzati solo a successo nella stessa transazione delle
scritture): al riavvio del plugin la sessione riparte dal checkpoint, senza
rielaborare il transcript integrale e senza duplicare memorie o assimilazioni.
L'assimilazione dei singoli estratti è tracciata per riga fonte e per singola
parte (`acquired_source.assimilated_at` + `acquired_part_progress`, D19/D23):
una fonte si assimila solo a tutte le parti consolidate, la finestra
comprende tutti i nuovi dal checkpoint (D24) e in troncatura il checkpoint si
ferma alla prima sezione effettivamente presentata.

## Classificazione dell'uso dei contenuti acquisiti (v3)

La lettura non è applicazione, e l'applicazione non è verifica (criticità 5).
Durante la riflessione il modello classifica l'uso concreto dei contenuti
acquisiti e la classificazione viene conservata con le **prove** che la
giustificano (`acquired_usage`, schema v6):

- `consulted` — letto e considerato, senza effetti concreti sul lavoro;
- `used` — usato concretamente nella sessione (es. un valore o una firma
  entrati nel codice prodotto);
- `applied` — riflesso in un'implementazione (artefatti della sessione
  derivano da quell'estratto);
- `verified` — applicato E verificato con prova osservabile nel transcript
  (test eseguiti, risultati, output che mostrano il funzionamento).

Regole:

- `evidence` (citazioni brevi dal transcript) è obbligatoria e non vuota per
  `used`/`applied`/`verified`, facoltativa per `consulted`;
- una procedura **applicata ma non testata NON è verificata**: la correttezza
  si verifica con prove osservabili, non si presume;
- la classificazione è **evidenza grezza, non stato epistemico**: lo stato
  epistemico delle memorie e il lifecycle restano gli unici assi di promozione
  (D2/D6) — la classificazione non li tocca;
- le voci riferiscono l'id BASE dell'estratto: le parti numerate `acN.pK` di
  un estratto oversize (D18) si classificano una volta sola, sulla base `acN`;
  ogni classificazione è validata (id presentato nel batch, vocabolario, prove
  obbligatorie) e registrata dentro la transazione di scrittura, tracciata al
  run di riflessione che l'ha prodotta.

## I due assi del modello dati

Ogni memoria ha **due assi ortogonali** (D2):

- `epistemic` — quanto è affidabile il contenuto:
  `observed` (visto direttamente) → `inferred` (dedotto) → `hypothesis`
  (proposta) → `verified` (confermato da verifiche) / `disputed` (evidenze in
  conflitto) / `refuted` (smentito);
- `lifecycle` — cosa è successo alla memoria: `active`, `superseded`, `merged`.

Smentita ≠ disattivazione: una memoria `refuted` resta normalmente `active`
(un tentativo fallito è un'esperienza verificata e utile). Il lifecycle cambia
solo tramite fold reversibili (`supersede`/`merge`/`restore`), mai dalla
riflessione.

## Archi

Gli archi collegano memorie con **etichette libere** (nessuna tassonomia
imposta: `relates`, `caused`, `part-of`, `contradicts`, `example-of`, …).
Gli archi proposti dal modello nascono sempre `proposed`: il modello non si
auto-certifica. La promozione a `supported` arriva da verifiche o esperienza
(`setEdgeStatus`), la rejection è uno stato (`rejected`), mai una cancellazione.

Le relazioni di lineage (`supersedes`, `merged-into`) descrivono i fold, non
associazioni: la BFS di retrieval le salta di default.

## Output attesi dal modello

Riflessione — oggetto JSON puro:

```json
{
  "memories": [
    { "kind": "...", "content": "...", "epistemic": "...", "tags": ["..."], "project": "..." }
  ],
  "edges": [ { "from": "new:0", "to": "m12", "relation": "..." } ],
  "aliases": [ { "text": "...", "memory": "new:0" } ],
  "acquisition_usage": [
    { "acquisition": "ac3", "classification": "applied", "evidence": ["..."] }
  ]
}
```

Consolidamento — oggetto JSON puro:

```json
{
  "knowledge": [
    { "content": "...", "epistemic": "...", "supersedes": "m12", "evidence": [3, 4] }
  ]
}
```

Ref: `new:N` = la N-esima memoria proposta nello stesso output; `mX` = id di
una memoria esistente listata nel contesto. Ogni memoria proposta deve essere
**autocontenuta**: leggibile senza il transcript.

## Validazione (D12)

L'output è validato **prima** di ogni scrittura: vocabolari per `kind` e
`epistemic`, content non vuoto, ref risolvibili, relation non vuota, no
self-edge, `evidence` nei seq del batch, classificazioni d'uso con id
estratto presentato nel batch e prove obbligatorie per
`used`/`applied`/`verified`. Gli errori sono aggregati. Le scritture
sono atomiche (una transazione per batch): output non validato o scrittura
fallita a metà → ROLLBACK, run `error`, DB intatto.

## Consolidamento (D13)

Gli episodi di una fonte hanno `seq` monotoni; il pass elabora solo
`seq > watermark` della fonte. Se non c'è incremento: `noop` senza chiamare il
modello. Le generalizzazioni sostituiscono le conoscenze precedenti tramite
`supersedes` (fold una-a-una, reversibile: la vecchia conoscenza resta leggibile
per lineage). Watermark e scritture sono nella stessa transazione: dopo una
qualunque interruzione, il retry riparte pulito.