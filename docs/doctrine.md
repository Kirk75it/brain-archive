# Dottrina di riflessione e consolidamento

Versione: **2** (`DOCTRINE_VERSION` in `src/core/doctrine.ts` — la versione è
parte del contratto con il modello ed è testata). La v2 aggiunge l'assimilazione
dei contenuti acquisiti dai tool e il retrieval associativo pre-riflessione (D16/D17).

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
contenuti documentali arrivano per **acquisizione selettiva** (D16): i tool
`read`/`skill`/`webfetch`/`fetch` (allowlist configurabile) lasciano un estratto
troncato (default 4000 caratteri) in `acquired_content`, deduplicato per
(sessione, hash); `edit`/`write` sulla stessa fonte la marcano `applied`. Il
filtro segreti scarta gli estratti con credenziali note prima della persistenza.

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
  "aliases": [ { "text": "...", "memory": "new:0" } ]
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
self-edge, `evidence` nei seq del batch. Gli errori sono aggregati. Le scritture
sono atomiche (una transazione per pass): output non validato o scrittura fallita
a metà → ROLLBACK, run `error`, DB intatto.

## Consolidamento (D13)

Gli episodi di una fonte hanno `seq` monotoni; il pass elabora solo
`seq > watermark` della fonte. Se non c'è incremento: `noop` senza chiamare il
modello. Le generalizzazioni sostituiscono le conoscenze precedenti tramite
`supersedes` (fold una-a-una, reversibile: la vecchia conoscenza resta leggibile
per lineage). Watermark e scritture sono nella stessa transazione: dopo una
qualunque interruzione, il retry riparte pulito.