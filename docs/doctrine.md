# Dottrina di riflessione e consolidamento

Versione: **6** (`DOCTRINE_VERSION` in `src/core/doctrine.ts` — la versione è
parte del contratto con il modello ed è testata). La v6 aggiunge la derivazione
dichiarata delle memorie dagli estratti acquisiti (`sources` →
`provenance.acquiredRefs`: provenienza dichiarata dal modello, mai una
verifica); la v5 aveva aggiunto l'estrazione completa del lavoro (capacità
esplorative) e la v4 la disciplina del pensiero esplorativo (congetture e
interpretazioni provvisorie si conservano con il proprio stato epistemico, mai
promosse a fatto per ripetizione o popolarità) e la conferma esplicita
dell'utente come unico ponte verso `verified` dalla riflessione; la v3 aveva
introdotto la classificazione dell'uso dei contenuti acquisiti
(consultata/usata/applicata/verificata) con riferimenti alle prove (D22); la v2
aveva introdotto l'assimilazione dei contenuti acquisiti e il retrieval
associativo pre-riflessione (D16/D17).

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
  (`procedure`), **preferenze dell'operatore** (`preference`);
- **pensiero esplorativo** (v4): ipotesi, congetture, intuizioni, analogie,
  interpretazioni provvisorie e possibilità non ancora verificate. Una conoscenza
  non deve essere dimostrata per meritare di essere conservata: il grado di
  certezza si etichetta, non è un criterio per scartare un'idea. Vedi la
  sezione dedicata sotto.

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
  (es. `observed` per l'applicazione diretta) ma il `verified` segue sempre la
  regola della conferma dell'utente (sotto);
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

## Pensiero esplorativo e conferma dei fatti (v4)

Il pass di riflessione conserva anche il **pensiero esplorativo**: congetture,
ipotesi, intuizioni, analogie e interpretazioni provvisorie non vanno scartate
solo perché non dimostrate. Lo stato epistemico si etichetta, non si usa come
criterio di eliminazione.

Mapping delle categorie esplorative sugli stati esistenti (nessuno stato nuovo):

| categoria conversazionale | stato epistemico |
| --- | --- |
| osservazione | `observed` |
| inferenza | `inferred` |
| ipotesi / congettura / intuizione / possibilità non verificata | `hypothesis` (il contenuto esplicita quale: «congettura: …») |
| interpretazione controversa o minoritaria | `disputed` (conservando gli argomenti contrari) |
| ipotesi confutata | `refuted` (conservando il motivo della confutazione; resta `active`) |

Regole:

- **congettura senza prove** → si conserva comunque come `hypothesis`;
- **ipotesi controversa** → `disputed`, mai promossa a fatto; argomenti favorevoli
  e contrari restano nel contenuto;
- **confutazione** → `refuted` con il motivo: la smentita è esperienza utile, si
  conserva la storia (transizioni via `record_verification`, reversibili);
- **ripetizione non promuove**: un'idea ripetuta in più messaggi o più sessioni
  non aumenta il grado di certezza — conta solo l'evidenza;
- **parità epistemica**: le idee dell'utente hanno lo stesso rigore delle idee del
  modello; non si privilegia né il consenso dominante né il dissenso — si valutano
  argomenti ed evidenze;
- **domande aperte e verifiche future** si conservano (nel contenuto o come
  memoria `hypothesis` a parte).

### Il `verified` e la conferma dell'utente

Un fatto entra con stato `verified` **solo** se il transcript mostra entrambe le
condizioni:

1. il fatto è stato presentato con formulazione precisa e **fonte o prova
   identificabile** (fonte attendibile o verifica riproducibile);
2. l'utente ha **confermato esplicitamente** quella formulazione.

La conferma autorizza la registrazione ma **non è da sola una prova oggettiva**:
senza fonte o prova il contenuto resta `hypothesis`/`inferred` (conservato, non
scartato). La conferma non è una richiesta testuale vuota: è la condizione che
permette alla scrittura di riflessione (transazione con run log e provenienza) di
registrare lo stato `verified`. Senza conferma, il fatto non viene promosso.

Nella reflection non si chiede conferma: le congetture, le associazioni
esplorative e le interpretazioni si conservano automaticamente con il corretto
stato. La conferma si richiede solo per un fatto che merita davvero di essere
consolidato come verificato.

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
    { "kind": "...", "content": "...", "epistemic": "...", "tags": ["..."], "project": "...", "sources": ["ac3"] }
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
`used`/`applied`/`verified`. Gli id in `sources` sono validati contro gli
estratti presentati nel batch, ma con una disciplina diversa: le associazioni
non valide vengono **scartate singolarmente con un warning** (statistiche del
run) e non invalidano la reflection — la derivazione è una dichiarazione, non
una verifica. Gli errori sono aggregati. Le scritture
sono atomiche (una transazione per batch): output non validato o scrittura
fallita a metà → ROLLBACK, run `error`, DB intatto.

## Consolidamento (D13)

Gli episodi di una fonte hanno `seq` monotoni; il pass elabora solo
`seq > watermark` della fonte. Se non c'è incremento: `noop` senza chiamare il
modello. Le generalizzazioni sostituiscono le conoscenze precedenti tramite
`supersedes` (fold una-a-una, reversibile: la vecchia conoscenza resta leggibile
per lineage). Watermark e scritture sono nella stessa transazione: dopo una
qualunque interruzione, il retry riparte pulito.

## Estensione v5: estrazione completa del lavoro (capacità esplorative)

La v5 è un'estensione **additiva** della v4: nessuna garanzia epistemica cambia
(`verified` = prova + conferma esplicita dell'utente, nessuna promozione per
ripetizione, archi `proposed`, parità epistemica, domande aperte conservate).
Il pass di riflessione è esplicitamente invitato a cogliere ciò che il metodo
esplorativo sviluppato con Storming chiedeva di conservare — ora capacità
dell'ecosistema, non di un singolo agente (D28):

- **errori con causa/lezione**: una procedura fallita è conoscenza riutilizzabile
  (kind `error`/`outcome`, stato secondo l'evidenza); conservare la causa o la
  lezione appresa, non solo il fallimento;
- **conoscenze trasferibili ad altri domini**: quando un pattern di una
  disciplina illumina un'altra, conservarlo citando il dominio d'origine e
  proporre l'arco verso la memoria correlata (l'analogia esplorativa resta
  `proposed`);
- **contraddizioni**: se una nuova osservazione contraddice una memoria già nel
  contesto, conservare ENTRAMBE, proporre l'arco `contradicts` ed etichettare gli
  stati secondo l'evidenza — non sovrascrivere e non eliminare la conoscenza
  precedente (il fold è reversibile e il lineage resta leggibile).

## Estensione v6: derivazione dichiarata dalle acquisizioni

La v6 è un'estensione **additiva** della v5: nessuna garanzia epistemica cambia.
Ogni memoria proposta dal pass di riflessione può dichiarare gli **ID base**
degli estratti acquisiti dai quali deriva il contenuto (campo `sources`
dell'output). Il sistema valida gli ID contro gli estratti presentati nel batch
(le parti `acN.pK` si mappano sulla base `acN`); gli id non presentati non
invalidano la reflection — la singola associazione viene scartata con un
warning nelle statistiche del run. I riferimenti validi sono persistiti in
`provenance.acquiredRefs` e recuperabili con `brain_get`.

Regole:

- gli ID identificano gli **artefatti acquisiti** (`acquired_content`), non
  necessariamente le fonti originali dei documenti;
- la derivazione è **dichiarata dal modello**, non verificata dal sistema: non
  cambia lo stato epistemico della memoria e non è una prova;
- una memoria può derivare da più estratti; se la derivazione non è
  ricostruibile il campo è assente — l'assenza è preferibile a un'attribuzione
  inventata;
- `consolidate()` non dichiara derivazioni dagli estratti: conserva la
  genealogia degli episodi di conversazione (`evidence` → `sourceRefs`), che è
  un'altra natura di provenienza.

Quattro piani distinti, mai fusi — nessuno promuove da solo lo stato
epistemico di una memoria:

| piano | dove vive | cosa risponde |
| --- | --- | --- |
| provenienza del workflow | `provenance.sourceRefs` | da quale sessione/episodio nasce la memoria |
| derivazione dichiarata | `provenance.acquiredRefs` | da quali estratti acquisiti il contenuto deriva (dichiarazione) |
| classificazione d'uso | `acquired_usage` (D22) | come gli estratti sono stati usati nella sessione, con prove |
| verifiche effettive | `verifications` | conferme/smentite con verdict e fonti |