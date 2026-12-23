# Decisioni di progetto

Registro delle decisioni architetturali di brain-archive, con motivazione.
Formato: contesto → decisione → razionale → conseguenze/limiti noti.

## D1 — Contratti da acp-kernel, nessun import runtime

**Contesto.** Lo spike (`docs/spike-kernel-reuse.md`) ha valutato il riuso del
kernel di billion-context (acp-kernel).

**Decisione.** Si adottano i *contratti* e le *discipline* del kernel
(fold-una-volta reversibile, id mai riutilizzati, lineage transitivo, mai delete
fisico, provenienza obbligatoria) senza importare codice.

**Razionale.** Il kernel risolve un problema diverso (compressione del contesto
di un proxy LLM in tempo reale); brain-archive è un archivio persistente a lungo
termine. Le discipline sono universali, il codice no: un import creerebbe un
accoppiamento fragile e porterebbe dipendenze non necessarie in un progetto a
zero dipendenze runtime (solo `node:sqlite`).

**Conseguenze.** Nessuna dipendenza da billion-context; i contratti sono
reinventati in ~300 righe e testati qui. La disciplina "fold = mark inattivo +
arco di lineage" è verificata dai test su id non riutilizzati e reversibilità.

## D2 — Due assi ortogonali: stato epistemico × ciclo di vita

**Contesto.** Lo schema v1 aveva un singolo colonna `status` che mescolava
affidabilità epistemica (`candidate/confirmed/refuted`) e ciclo di vita
(`superseded/merged`). Errore concettuale: una conoscenza smentita non va
disattivata.

**Decisione.** Colonne separate:
- `epistemic ∈ observed | inferred | hypothesis | verified | disputed | refuted`
- `lifecycle ∈ active | superseded | merged`

Il lifecycle cambia **solo** tramite operazioni di fold (`supersede`, `merge`,
`restore`), sempre con un arco di lineage. Le verifiche (`recordVerification`)
e gli aggiustamenti epistemici (`setEpistemic`) non toccano mai il lifecycle.

**Razionale.** Un tentativo fallito è un'esperienza *verificata* e utile da
conservare: `refuted` + `active`. Confondere i due assi porterebbe a perdere
proprio la conoscenza più preziosa (gli errori noti).

**Conseguenze.** Migrazione v1→v2 con mapping dei cinque stati storici:
`candidate→hypothesis/active`, `confirmed→verified/active`, `refuted→refuted/active`,
`superseded→hypothesis/superseded`, `merged→hypothesis/merged`. La migrazione è
testata (DB v1 ricostruito in test). Limite accettato: il mapping perde
informazioni storiche (un `superseded` v1 non dice *da chi*); recuperabile dai
futuri archi creati dopo la migrazione.

## D3 — Lifecycle solo via fold, sempre con arco di lineage

**Decisione.** `supersede(old,new)` crea `new -supersedes-> old` (status
`supported`) e porta old a `superseded`; `merge(survivor,absorbed)` crea
`absorbed -merged-into-> survivor` (`supported`) e porta absorbed a `merged`;
`restore(id)` ritira gli archi di lineage del fold e riporta a `active`.
Nessuna API scrive il lifecycle senza un arco; nessun delete fisico.

**Razionale.** Reversibilità del fold (contratto kernel): ogni inattivazione è
spiegabile e annullabile; il contenuto foldata resta leggibile per lineage.

**Conseguenze.** Guardie: no self-fold, estremi esistenti, source deve essere
`active`. Limite noto: nel supersede la memoria foldata è il *target*, nel merge
è la *sorgente* (asimmetria semantica degli archi); `restore` gestisce entrambe
le direzioni. La ri-proposal di un arco rejected/retracted rianima la stessa
riga (D5): la rejection precedente non resta un record indipendente.

## D4 — Etichette di relazione libere, stati dell'arco controllati

**Decisione.** La colonna `edges.relation` è TEXT libera (il modello ha libertà
propositiva); il piano suggerisce un vocabolario *non vincolante*
(`relates | part-of | caused | contradicts | example-of | verified-by |
supersedes | merged-into`) ma non vincolante. Lo `status` dell'arco invece è
vocabolario controllato con CHECK: `proposed | supported | rejected | retracted`.

**Razionale.** Imporre una tassonomia rigida strozzerebbe la proposizione di
relazioni nuove; gli stati degli archi servono invece alla traversal
(proposed/supported attraversabili, rejected/retracted no) e devono essere
chiusi. Le due relazioni di lineage (`supersedes`, `merged-into`) sono
riconoscibili via `isLineageRelation()` per la BFS.

## D5 — Idempotenza degli archi e ri-proposal

**Decisione.** `createEdge` è idempotente sulla terna `(from,to,relation)`
(UNIQUE): se l'arco esiste come `proposed`/`supported` viene restituito
invariato; se esiste come `rejected`/`retracted` viene *rianimato* a `proposed`
con la nuova provenienza, sulla stessa riga.

**Razionale.** I pass di riflessione sono ripetibili (consolidamento
incrementale idempotente): ri-proposal non deve duplicare archi. La rianimazione
permette al modello di riproporre un'associazione respinta dopo nuova evidenza.

**Limiti accettati.** (a) La rejection precedente non è conservata come record
indipendente — la provenienza dell'arco viene sovrascritta. (b) `setEdgeStatus`
è permissiva in v1 (qualsiasi transizione); un eventuale stato machine più
rigoroso è rimandato finché un consumer non ne ha bisogno.

## D6 — Transizioni delle verifiche

**Decisione.** `recordVerification(memoryId, verdict, sourceRefs, runId?)`:
- `confirm`: se `refuted` → `disputed`, altrimenti → `verified`
- `refute`: se `verified` → `disputed`, altrimenti → `refuted`
- `update`: nessun cambio epistemico (registra solo l'evento)

Il lifecycle non viene mai toccato. Ogni verifica appende una riga in
`verifications` con refs dell'evento sorgente e run id: la catena è l'audit
trail epistemico.

**Razionale.** Un'evidenza in conflitto non decide da sola: passa a `disputed`
(l'umano o un pass di riflessione risolverà). `refute` su una memoria `observed`
la rende `refuted` senza stato stabilito da contradire; il contenuto resta.

## D7 — Retrieval: FTS5 seed + BFS con lineage escluso + budget a drop interi

**Decisione.** La ricerca (`searchSubgraph`) è interamente locale:
1. Query sanitizzata (fold accenti NFD, split su non-alfanumerici, token OR-join
   con virgolette) → FTS5 su `memories_fts` + `aliases_fts` → seed (bm25).
2. Boost soft sul `project` corrente se indicato — **mai hard filter**: i tag sono
   filtri, non confini (principio 1 del piano).
3. BFS ≤2 salti (configurabile) sugli archi `proposed`/`supported`, direzioni
   out/in/both; gli archi di lineage (`supersedes`, `merged-into`) sono esclusi
   di default (`skipLineage: true`): la lineage spiega il passato, non associa;
   le memorie `inactive` non si espandono di default.
4. Budget token (default 2000, stima `ceil(len/4)` + overhead 24/item e 8/archi):
   il drop scarta **item interi** dalla coda (expanded più lontani prima, poi
   seed peggio classificati) — mai slice del contenuto. `truncated: true` segnala
   il taglio.

**Razionale.** Recupero associativo: il seed matcha per lessico, la memoria
collegata può condividerne zero token ma resta raggiungibile via arco (testato).
Il drop a item interi preserva la leggibilità: un contenuto troncato a metà è
peggiore di un'assenza.

**Fuori scope (esplicito).** Nessun embedding/vector search in v1: gli archi
coprono la distanza semantica (principio del piano). Se un giorno servirà, il
punto di innesto è il passo seed.

## D8 — Alias immutabili in v1

**Decisione.** `addAlias` esiste; non c'è API di rimozione/aggiornamento alias.
La correzione di un alias sbagliato = aggiungere l'alias corretto (il vecchio
resta come pista). `findMemoryByAlias` fa match esatto case-insensitive con
trim; in caso di collisione vince l'alias più vecchio.

> **Superata (2026-12-19):** la semantica "collisione → vince il più vecchio"
> è stata sostituita dal molti-a-molti — vedi D10. Resta valido il resto della
> decisione (nessuna API di rimozione in v1; `findMemoryByAlias` è ora un
> helper di compatibilità che restituisce la prima memoria tra tutte le
> associate).

**Razionale.** Minimizzare la superficie API in v1; un alias è metadato di
riconoscimento, non contenuto — la sua rimozione non giustifica una macchina
(soft-delete, indici FTS da riallineare) in questa fase.

## D10 — Alias molti-a-molti: nessuna perdita di associazioni

**Contesto.** La revisione dell'operatore (2026-12-19) ha osservato che un
termine come "Qwen4" o "Loom" può identificare numerose esperienze e conoscenze
differenti: il modello "collisione → vince il più vecchio" di D8 perdeva le
associazioni aggiuntive.

**Decisione.** Relazione molti-a-molti su `aliases`:
- lo stesso testo può riferirsi a più memorie; una memoria può avere più alias;
- unico vincolo: la coppia `(lower(text), memory_id)` non si duplica —
  indice UNIQUE `idx_aliases_text_memory` (migrazione v3 con dedup difensivo
  che conserva la riga più vecchia per ogni coppia esistente);
- `addAlias` è idempotente sulla coppia (trim + case-insensitive): se l'associazione
  esiste già restituisce la riga esistente;
- `listMemoriesByAlias(text)` restituisce **tutte** le memorie associate
  (dalla più vecchia); `findMemoryByAlias` resta come compat (prima o null);
- il retrieval (`searchSubgraph`) era già molti-a-molti a valle (join FTS per
  riga alias con dedup per-id): ora è coperto da test dedicati, incluse le
  interazioni con `maxSeeds` e il budget token su risultati numerosi.

**Razionale.** Le associazioni di riconoscimento sono conoscenza: "Qwen4" su
dieci memorie diverse sono dieci fatti, non una collisione. Il dedup sulla
coppia previene solo la vera ridondanza (stesso alias due volte sulla stessa
memoria), non la ricchezza del grafo.

**Conseguenze.** Lo schema passa a v3 (migrata in modo difensivo: DB v2 con
coppie duplicate si convertono senza perdita, testato). `listAliasesByText`
nuova per ispezione/debug. Limite accettato: un alias molto generico può
generare molti seed — gestito dai tetti esistenti (`maxSeeds`, budget a drop
interi), mai scartando in silenzio: `truncated` segnala il taglio.

## D9 — Stima token euristica e provenienza obbligatoria

**Decisione.** `estimateTokens(text) = ceil(text.length/4)`: il budget è
consultivo (il modello valuta il sottografo), non va a-token-perfetto. La
provenienza (`{sessionId, sourceRefs[], mode, provider, runId, capturedAt}`) è
**obbligatoria** in ogni scrittura (createMemory, createEdge, fold, verifica):
nessuna conoscenza entra nell'archivio senza traccia della sua origine.

**Razionale.** Un estimatore esatto richiederebbe il tokenizer del provider
(target-dependent); il budget di retrieval ha tolleranza dell'ordine del 20-30%.
La provenienza obbligatoria è la disciplina del kernel resa vincolo di tipo:
le verifiche future (D6) dipendono dalle `sourceRefs`.

## D11 — Provider: host iniettabile + openai-compat autonomo

**Contesto.** Il core deve restare indipendente dall'host (decisione dell'operatore,
Fase 2): l'integrazione OpenCode deve poter iniettare il modello host senza
configurazione, ma la CLI deve funzionare da sola (es. contro Loom su NPU via
endpoint OpenAI-compatible).

**Decisione.** `LlmProvider` è l'unico contratto del core verso il modello:
`{ name, model?, complete(messages, opts) }`. Due implementazioni di riferimento:
- `hostProvider(fn)` — l'integrazione avvolge la propria funzione di completamento;
  zero configurazione, nessun secondo server, nessun SDK nel core;
- `createOpenAiCompatProvider(cfg)` — endpoint Chat Completions generico
  (`baseUrl` + `model` + `apiKey` opzionale), `fetch` iniettabile per i test;
  usato autonomamente dalla CLI tramite `~/.brain/config.json`.

Risoluzione del provider (ordine): esplicito (deps/flag) → config (`openai-compat`)
→ host (iniettato) → errore con guida operativa. La CLI non accetta `--provider host`
(il modello host esiste solo dentro l'integrazione): errore con spiegazione.

**Razionale.** Un solo punto di iniezione rende il core testabile con un provider
finto deterministico (`FakeProvider`) e permette alla stessa logica di riflessione
di girare sia dentro l'host sia standalone. `fetch` iniettabile evita di mockare
il modulo globale nei test.

**Conseguenze.** Il core non importa alcun SDK host né legge variabili d'ambiente:
la risoluzione della `apiKey` (config o env) è responsabilità di chi costruisce il
provider. Limite accettato: `createOpenAiCompatProvider` copre solo Chat
Completions; provider con formati diversi (es._responses) richiedono un adapter
proprio — il contratto `LlmProvider` li accoglie senza modifiche al core.

## D12 — Validate-then-write: l'output del modello non entra mai nel DB senza validazione

**Contesto.** Riflessione e consolidamento producono output non fidati da un LLM.
L'operatore richiede: "valida sempre l'output del modello prima di scrivere nel
database".

**Decisione.** Pipeline a tre stadi separati:
1. **Validazione input** (sessionId, transcript/episodi, seq interi positivi unici):
   errore prima di aprire run o chiamare il modello;
2. **Validazione output** (`validateReflectOutput` / `validateConsolidateOutput`):
   vocabolari controllati per `kind`/`epistemic`, content non vuoto, ref
   `new:N`/id risolvibili sul DB, relation non vuota, no self-edge, `evidence`
    limitati ai seq del batch corrente. Tutti gli errori sono aggregati e riportati
   insieme (non solo il primo);
3. **Scrittura atomica**: tutte le scritture del pass (memorie, archi, alias,
   fold, watermark) avvengono in un'unica transazione SQLite. Qualsiasi fallimento
   a metà → ROLLBACK completo.

Ogni pass è un `run` tracciato (`runs`): aperto prima della chiamata al modello,
chiuso con `outcome: ok | error` e statistiche. Un run fallito non lascia scritture
ma resta la traccia dell'accaduto. Gli archi proposti dal modello nascono sempre
`proposed` (il contratto `createEdge` non accetta status dall'esterno): il modello
non si auto-certifica — la promozione a `supported` arriva da verifica/esperienza.

**Razionale.** La separazione dei tre stadi rende ogni classe di errore visibile e
riportabile: input malformato (errore del chiamante), output malformato (errore del
modello, run `error`, DB intatto), fallimento a metà scrittura (rollback, retry
pulito). L'atomicità per transazione è la garanzia più forte disponibile con
`node:sqlite` senza WAL complesso.

**Conseguenze.** Un output parzialmente valido (es. 2 memorie good + 1 bad) viene
rifiutato interamente: in v1 si preferisce la coerenza a estrarre il buono — il
retry con prompt corretto è economico. Limite accettato: la validazione structural
non giudica la qualità semantica dell'output (un contenuto sbagliato ma ben formato
passa): la qualità epistemica è governata da verifiche (`verifications`) e fold.

## D13 — Consolidamento: watermark incrementale, transazione = idempotenza

**Contesto.** Il consolidamento trasforma episodi incrementali di una fonte
(sessione) in generalizzazioni (`knowledge`). Deve essere idempotente,
incrementale e recuperabile dopo un'interruzione (richiesta dell'operatore).

**Decisione.** Ogni fonte (`sources.session_id`) ha un `watermark`: l'ultimo seq
elaborato. Il pass:
1. carica gli episodi con `seq > watermark` (ordinati per seq); se nessuno →
   esito `noop` **senza** aprire run e **senza** chiamare il modello;
2. dà in contesto le conoscenze già consolidate della fonte (tag
   `source:<sessionId>`, attive) per evitare duplicati e proporre fold;
3. scrive in un'unica transazione: un'esperienza `observed` per episodio
   (tag `source:<sessionId>` + `seq:<n>`), le conoscenze generalizzate (tag
   `knowledge` + `source:<sessionId>`, provenienza con i refs `evidence`),
   eventuali fold via `supersede()` (reversibile: la conoscenza sostituita resta
   leggibile per lineage), e l'aggiornamento del watermark.

**Idempotenza/ripresa.** La transazione comprende anche il watermark: un
interruzione a metà → ROLLBACK → watermark invariato → il retry rielabora lo
stesso incremento da zero, senza duplicati. Testato con un errore iniezione
(supersede self-reference) e ripresa con risposta corretta.

**Razionale.** Watermark + transazione danno le tre proprietà con una sola
meccanica (nessuna tabella di "episodi processati" da sincronizzare). Il `noop`
senza chiamata al modello rende la riesecuzione a costo zero.

**Conseguenze.** Limite noto: il contesto di conoscenze è scoped alla sola fonte
(`source:<sessionId>`): generalizzazioni cross-fonte richiedono un pass separato
(non in v1). Gli episodi sono dati in input dal chiamante (CLI: file JSON/JSONL);
l'indexing delle sessioni host è responsabilità dell'integrazione (Fase 3).

## D14 — Plugin OpenCode: guscio sottile, tutto il modello nel core testabile

**Contesto.** La Fase 3 porta il brain dentro OpenCode (plugin server: tool +
hook di sessione). Il rischio è duplicare logica nel glue host: prompt, validazione
e scritture divergerebbero da CLI e core, e il glue non sarebbe testabile senza
un runtime OpenCode.

**Decisione.** Il plugin è un guscio sottile (`src/plugin/`) sopra il core:
ogni superficie è un modulo puro con dipendenze iniettabili, testato con fake
(`tests/plugin-*.test.ts`):
- `options.ts` — risoluzione opzioni (plugin → `~/.brain/config.json` → default),
  errori espliciti su valori malformati;
- `host.ts` — `createHostProvider(generate, getModel)`: il modello host arriva da
  `ctx.experimental.generate.text` (generazione stateless prompt→testo, i messaggi
  vengono appiattiti in `[role]\ncontent`); `captureModelRef` valida best-effort il
  `Model.Ref` catturato dall'hook `context` per il run log; il `model` del provider
  è un getter dinamico (cambio modello in sessione riflesso subito);
- `transcript.ts` — appiattimento dei messaggi persistiti (`SessionMessageInfo`) in
  transcript per la riflessione (solo traiettoria: testo + chiamate tool con stato,
  mai payload) ed estrazione del primo messaggio utente (forma AI SDK) per il
  retrieval; cap 100k caratteri, si tiene la coda;
- `inject.ts` / `tools.ts` / `reflect-trigger.ts` — iniezione, tool
  `brain_search`/`brain_get`/`brain_link`, trigger idle;
- `index.ts` — `wireBrain(ctx, deps)` cabla tutto su `Plugin.Context` e ritorna
  `dispose()`; `Plugin.define({id:"brain-archive"})` è 3 righe.

Provider del plugin: `resolveProvider({config, host})` — la config openai-compat
ha la priorità, senza config si usa il modello host (zero chiavi, zero secondo
server, principio 4 del piano). Cablaggio testato con un `Plugin.Context` fake
(parziale): `tool.transform`, `session.hook`, `session.context`,
`experimental.generate` rinviato. `wireBrain` accetta `deps.config` per
l'ermeticità dei test (la config reale dell'operatore non entra nei test).

**Razionale.** Il core resta host-agnostic (D11) e la stessa logica di riflessione
gira identica da CLI e da plugin: un bug di validazione si corregge una volta.
I test del glue usano fake minimi, non mock del runtime: nessuna dipendenza da
OpenCode nella suite (il tipo `Plugin.Context` è l'unica superficie che il fake
imita).

**Conseguenze.** La generazione host è stateless (niente ruoli nel provider
sottostante): il prompt appiattito è la forma che il modello host vede — limite
accettato, coperto dal contratto `LlmProvider`. Limite noto: il wiring su
`Plugin.Context` reale è verificato solo da test manuale in sessione (le API
`tool.transform`/`session.hook`/`experimental.idle` sono del runtime host, non
testabili in suite). Limite: un solo host (OpenCode); altri host richiederanno
un guscio proprio sopra lo stesso core.

## D15 — Iniezione cacheata e trigger idle con tre guardie

**Contesto.** L'iniezione del sottografo gira a ogni chiamata dell'hook `context`
(ogni turno); il trigger di riflessione gira a ogni idle della sessione. Entrambi
possono fire spesso: il costo va controllato senza perdere qualità.

**Decisione.**
- **Iniezione**: il testo è calcolato una volta per sessione e cacheato in una
  `Map<sessionID, string|null>` (cap 500 sessioni, eviction FIFO). Anche il
  `null` (nessuna memoria rilevante) viene cacheato: il prefisso del prompt resta
  identico tra i turni della sessione → prompt-cache del provider. Nessun messaggio
  utente → nessuna query e **nessuna cache** (si riprova al turno successivo).
- **Trigger idle** (`createReflectTrigger`): tre guardie — `inFlight` (una
  riflessione per sessione alla volta), throttle temporale (default 5 min, che
  vale **anche** dopo un fallimento: un provider rotto non deve essere martellato),
  delta messaggi (si riflette solo se `messageCount` è cresciuto rispetto
  all'ultimo pass **riuscito**; il contatore è in memoria, non nel db: al restart
  si riparte puliti, il transcript è ricompleto). Stato per sessione con cap
  (default 500, eviction della più vecchia).

**Razionale.** La cache per sessione tiene stabile il prefisso (economicità) e
rende l'iniezione deterministica tra i turni. Le tre guardie del trigger coprono
tre failure mode distinti: concorrenza (due idle ravvicinati), costo (pass ripetuti
su transcript invariato) e resilienza (retry oltre la finestra, mai a ripetizione).
Il contatore del delta in memoria è una scelta: persisterebbe stato effimero nel
db del core, contro la disciplina "il db contiene conoscenza, non stato di
sessione".

**Conseguenze.** Limite noto: una sessione la cui prima query non trova nulla non
riceve iniezione nemmeno dopo che il brain ha imparato (la cache `null` regge per
tutta la sessione) — accettato per la stabilità del prefisso; i tool
`brain_search`/`brain_get` restano on-demand. Limite: con `reflectThrottleMs: 0`
il throttle non opera (opzione ammessa per test/uso intensivo). Il log del
trigger va su stderr solo per errori (i run ok sono nel db): il plugin non
inquina l'output della sessione.

> **Aggiornato da D17**: il contatore delta non è più solo in memoria — è
> persistito in `reflect_checkpoints` e il transcript del pass è incrementale
> (solo il nuovo + coda di contesto), non integrale.

## D16 — Acquisizione selettiva dei contenuti tool: allowlist, dedup, filtro segreti

**Contesto.** Il transcript della riflessione è volutamente leggero (solo
traiettoria, D14): i contenuti documentali letti dai tool (file, skill, pagine
web) non ci sono. Ma sono la materia prima più ricca per le memorie: senza di
essi la riflessione non può trasformare contenuti documentali in conoscenza
associata. Catturare tutto è la risposta sbagliata: rumore, costo, e rischio di
persistere credenziali.

**Decisione.** Acquisizione **selettiva** nel guscio plugin (`src/plugin/capture.ts`
+ `src/core/acquisition.ts`, schema v4 `acquired_content`):

- allowlist di tool documentali (`read`, `skill`, `webfetch`, `fetch`;
  configurabile via `captureTools`), hook `tool.execute.after`;
- ogni cattura ha provenienza completa: `sourceKind` (file/skill/url/text),
  `sourceRef` (path, nome skill, url), `location` (es. `L10-40`), `toolName`,
  `messageId`/`toolCallId`;
- estratto **troncato** alla testa (`captureMaxChars`, default 4000): il modello
  assimila, non archivia documenti interi;
- **dedup** per (sessione, hash sha256 del contenuto): ri-catture incrementano
  `times_captured` invece di duplicare righe;
- **filtro segreti** (`containsSecrets`: chiavi private, `sk-`/`ghp_`/token,
  `api_key=`, bearer): estratto scartato prima della persistenza, log esplicito;
- `edit`/`write` sulla stessa fonte marcano la riga `applied` (il contenuto è
  stato effettivamente usato, non solo letto) — distinzione che la dottrina v2
  usa per gli stati epistemici;
- il hook è sincrono e **mai-throw**: un errore di cattura non deve mai rompere
  la sessione host.

**Razionale.** L'allowlist tiene fuori i tool di esecuzione (bash, grep): il loro
valore per la riflessione è la traiettoria (già nel transcript), non il payload.
Il dedup per hash tiene il db piccolo anche su sessioni lunghe. Il filtro
segreti è deterministico e precede la persistenza: una credenziale non deve
diventare memoria nemmeno transitoriamente. `applied` nasce da un segnale che il
plugin già vede (l'edit sulla fonte) senza euristiche sul contenuto.

**Conseguenze.** Limite: il filtro segreti è a pattern, non esaustivo — la
dottrina v2 chiede comunque al modello di ignorare frammenti sensibili negli
estratti (difesa in profondità). Limite: `sourceRef` è ciò che il tool dichiara
(path relativo ecc.): la risoluzione fisica è rimandata al retrieval. Gli
estratti pending si assimilano alla riflessione (D17), non immediatamente.

## D17 — Riflessione incrementale con checkpoint persistiti e retrieval associativo

**Contesto.** D15 teneva il contatore delta in memoria e mandava il transcript
integrale a ogni pass: dopo un riavvio del plugin la sessione si rifletteva
daccapo (costo, duplicazione) e il pass era "cieco" rispetto a ciò che il brain
sa già e rispetto ai contenuti tool acquisiti (D16).

**Decisione.** Tre meccanismi, tutti nel core (testabili senza host):

- **checkpoint persistiti** (`reflect_checkpoints`: `processed_count`,
  `acquisition_seq`, `last_reflected_at`) scritti da `reflect()` nella **stessa
  transazione** delle scritture derivate, avanzati solo a successo — stessa
  disciplina del watermark di consolidamento (D13): un'interruzione lascia il
  checkpoint dov'era, il retry riparte pulito;
- **finestra incrementale** (`flattenWindow` nel trigger): al pass vanno solo i
  messaggi significativi nuovi + una coda di contesto recente
  (`contextMessages`, default 20) per interpretarli; il delta idle→idle lavora
  sul conteggio totale, non sulla finestra; lo stato in memoria del trigger si
  reinizializza dal checkpoint (riavvio = ripartenza, non re-elaborazione);
- **retrieval associativo pre-riflessione**: la query dei messaggi utente
  (`buildReflectQuery`) cerca il sottografo FTS5+BFS (`searchSubgraph`, progetto
  = boost soft, mai esclusione) e il rendering va nel prompt come «Conoscenze
  correlate»; gli estratti D16 pending (dall'`acquisition_seq` del checkpoint)
  vanno nel prompt come materia da assimilare (regole nella dottrina v2).

**Razionale.** Il costo del pass cresce con l'attività nuova, non con la durata
della sessione. L'atomicità checkpoint+scritture rende la riflessione
idempotente e riprendibili come il consolidamento. Il retrieval pre-pass
riduce le duplicazioni alla fonte (il modello vede cosa sa già e propone al più
un arco) e cross-progetto per costruzione (boost, non filtro).

**Conseguenze.** Limite: i messaggi oltre la coda di contesto non sono mai
rielaborati (accettato: il recente conta; il transcript integrale resta nel db
host). Limite: `processed_count` conta i messaggi significativi, non i
caratteri — una sessione con messaggi enormi può troncare alla coda. Il
`acquisition_seq` assimila ogni estratto una volta sola per sessione: se il
modello non ci fa niente, l'estratto non riappare (nessuna loop di
riassimilazione).

## D18 — Acquisizioni a batch: il checkpoint avanza solo su ciò che è stato presentato e consolidato

**Problema.** Il pass di riflessione recuperava fino a 50 estratti pending ma
il prompt ha un budget (`ACQ_TOTAL_MAX_CHARS = 24000`) con troncatura per voce
(`ACQ_ITEM_MAX_CHARS = 4000`): in pratica ~6 estratti entravano davvero e gli
altri venivano «omessi per budget» — mentre il checkpoint
(`acquisition_seq`) avanzava al max di TUTTI i pending. Risultato: documentazione
letta durante la sessione poteva essere saltata **per sempre**, senza traccia.

**Correzione.** Gli estratti non si troncano più e non si omettono più:
- `splitAcquisitions`: gli estratti oversize diventano parti numerate
  (`acN.p1`, `acN.p2`, …) che ricomposte riproducono l'originale;
- `planBatches`: partizionamento in batch che rispettano il budget (costo =
  contenuto + overhead di rendering per voce), ordine preservato;
- ogni batch è un run indipendente (`runs` con `stats.batch`/`stats.batches`);
- checkpoint, scritture e assimilazione delle fonti stanno nella STESSA
  transazione del batch: `acquisition_seq` arriva al max del batch CORRENTE e
  `processed_count` solo con l'ultimo batch; ROLLBACK → il batch viene
  riprocessato da pulito al retry.

**Razionale.** Nessun contenuto va perso per limite di budget: il checkpoint è
la verità su cosa è stato effettivamente presentato E consolidato, non su cosa
è stato recuperato. L'atomicità batch rende la ripresa esatta (dal primo batch
incompleto) senza duplicati né buchi.

**Conseguenze.** Un pass può richiedere più chiamate al provider (una per
batch); le parti dello stesso estratto possono finire in batch diversi (il
prompt istruisce il modello a trattare `[parte k/n]` come un'unica materia). Il
budget resta un limite PER batch: il numero di batch cresce col volume, non si
perde nulla.

## D19 — Provenienza multipla degli estratti: contenuto globale, fonti per riga (schema v5)

**Problema.** Il dedup era per `(sessione, hash)`: lo stesso estratto
consultato da due file/repo/sessioni diversi generava righe separate o,
peggio, la seconda provenienza si perdeva (solo `times_captured` saliva). Una
conoscenza documentata in più posti non era più riconducibile a tutte le fonti.

**Correzione.** Schema v5 — separazione contenuto/provenienza (molti-a-molti):
- `acquired_content`: dedup GLOBALE per hash (id e hash stabili, indice
  univoco su `content_hash`); il testo esiste una sola volta;
- `acquired_source` (nuova): una riga per ogni `(contenuto, sessione, fonte,
  posizione)` con tool, messaggio, tool-call, data di cattura, `applied_at` e
  `assimilated_at`;
- `markApplied` marca `applied_at` sulla riga fonte: lo stato «applicata» è
  per-sessione (derivato da `sessionStatus`), mai globale — la stessa
  conoscenza usata in una sessione e sola letta in un'altra ha stati diversi;
- assimilazione tracciata per riga fonte: `markSourcesAssimilated` lavora
  dentro la transazione di scrittura di `reflect()` (rollback → non assimilata
  → riprocessata); il pending della riflessione è «contenuti con almeno una
  riga fonte non assimilata della sessione»;
- migrazione v4→v5: backfill di una riga fonte per ogni contenuto esistente,
  merge dei duplicati cross-sessione sulla riga più vecchia (keeper) con
  `times_captured` sommato; assimilazione pre-v5 approssimata dal watermark
  per sessione (`reflect_checkpoints.acquisition_seq`).

**Razionale.** Una stessa conoscenza deve restare riconducibile a tutte le
fonti che l'hanno documentata, senza duplicare il contenuto (hash stabile).
L'assimilazione per riga fonte rende la riflessione incrementale precisa e
resistente ai riavvii, e permette la ripresa esatta dei batch (D18).

**Conseguenze.** `listPendingAcquisitions` non filtra più per watermark seq
(l'assimilazione è per riga fonte); `status` della riga contenuto resta un
marker aggregato di ispezione, lo stato per-sessione è derivato. Il backfill
approssima l'assimilazione pre-v5 col watermark: le righe sources non hanno la
storia esatta di quando sono state riflettute.

## D20 — Query di retrieval sulla finestra recente, non sul transcript iniziale

**Problema.** `buildReflectQuery` concatenava i messaggi utente dall'INIZIO
della sessione (troncati a 2000 caratteri): su sessioni lunghe cambiate di
argomento più volte il retrieval era dominato dai primi messaggi — una
riflessione sull'attività recente (es. lavoro su ESP32) non recuperava le
conoscenze corrispondenti se la sessione era iniziata su un altro topic.

**Correzione.** `buildReflectQueryForWindow` assembla la query con priorità:
(a) testi utente della NUOVA finestra da consolidare (la stessa che
`flattenWindow` manda nel prompt); (b) riferimenti alle fonti degli estratti
pending (`acquired_source`): i contenuti documentali dello stesso intervallo;
(c) contesto precedente limitato SOLO come fallback — se la finestra non ha
testo utente e non ci sono fonti, gli ultimi messaggi utente che stanno nel
budget. Con testo di finestra il contesto precedente non viene aggiunto: il
modello lo vede comunque nel transcript (coda di contesto) e la query serve al
retrieval, non alla narrazione. FTS5+BFS invariati (nessun embedding):
`buildMatch` OR-joina finestra e fonti in un unico set di recall.

**Razionale.** Il rumore del retrieval cresce con l'attività nuova, non con la
durata della sessione — stesso principio della finestra incrementale di D17.
L'inizio della sessione non è «il topic della sessione»: è il messaggio più
vecchio.

**Conseguenze.** Se la finestra ha solo messaggi non-utente (assistant-only),
la query ricade sulla coda precedente: retrieval più debole ma non nullo. I
token corti («l», «il») restano rumorosi — comportamento preesistente di
`buildMatch`, non affrontato qui. `buildReflectQuery` (sessione intera) resta
esportato per chiamate dirette.

## D21 — Acquisizione a categorie: configurazione esplicita, nessuna cattura silenziosa

**Problema.** `captureTools` accettava nomi di tool arbitrari ma
`planCapture` riconosceva solo tool hardcodati (`read`, `skill`, `webfetch`,
`fetch`): un nome custom passava l'allowlist e poi svaniva in silenzio. La
configurazione non dichiarava *quali kinds di operazione* siano acquisibili.

**Correzione.** Acquisizione a categorie (`captureCategories`):
- `file-read` (attiva: `read`), `documentation` (attiva: `webfetch`, `fetch`,
  `skill`), `document-search` (disattiva: `grep`, `glob`, limite 2000),
  `command-exec` (disattiva: `bash`, limite 2000), `file-modify` (attiva:
  `edit`, `write` — nessun contenuto, solo marker di apply);
- ogni categoria dichiara `enabled`/`maxChars`/`tools` (override espliciti);
  `captureMaxChars` globale alimenta le categorie senza limite proprio;
- `captureTools` diventa un'allowlist ESPLICITA che restringe la cattura dei
  contenuti (default: nessuna → governano le categorie); un tool nell'allowlist
  che nessuna categoria mappa viene segnalato UNA volta nel log (niente più
  svanire silenziosi);
- i marker di apply (`file-modify`) sono governati dalla categoria, non
  dall'allowlist dei contenuti;
- `planCapture` (legacy) resta invariato; la logica nuova vive in
  `planCaptureForTool`/`resolveCategories`.

**Razionale.** Non si acquisisce automaticamente tutto ciò che restituisce un
tool: risultati di ricerca e output di comandi sono rumorosi e raramente
materia documentale — sono opt-in esplicito. I tool custom diventano utilizzabili
dichiarandoli in una categoria (niente hardcode nascosti) e le incoerenze di
configurazione producono un segnale esplicito.

**Conseguenze.** Il default di `captureTools` cambia da `[read, skill,
webfetch, fetch]` a `null`: l'insieme dei tool catturati di default è
invariato (quelli delle categorie attive), ma la semantica passa da
«allowlist» a «restringimento». L'override `tools` di una categoria
SOSTITUISCE il default (non è un'unione). Filtri segreti, dedup globale e
limiti per categoria restano invariati.

## D22 — Classificazione d'uso dei contenuti acquisiti, con prove (schema v6)

**Problema.** «read» e «applied» sono segnali grezzi (quest'ultimo solo quando
edit/write opera sullo STESSO path): una conoscenza usata per produrre codice
in un file diverso non veniva riconosciuta come applicata, e nulla distingueva
«solo letta» da «usata concretamente / applicata in un'implementazione /
verificata con prove».

**Correzione.** Tabella `acquired_usage` (schema v6): durante la riflessione il
modello classifica l'uso concreto di ogni estratto — `consulted` / `used` /
`applied` / `verified` — con `evidence` (citazioni brevi dal transcript,
obbligatorie e non vuote per `used`/`applied`/`verified`, facoltative per
`consulted`). Le classificazioni:
- riferiscono l'id BASE dell'estratto (le parti `acN.pK` di D18 si mappano su
  `acN`): una classificazione per estratto;
- sono validate come il resto dell'output (vocabolario, id presentati nel
  batch, prove obbligatorie), con errori aggregati (D12);
- sono persistite dentro la transazione del batch e tracciate al run di
  riflessione che le ha prodotte (provenienza completa);
- **non toccano lo stato epistemico**: sono evidenza grezza — il lifecycle
  delle memorie resta l'unica via di promozione (D2/D6). Una procedura
  applicata ma non testata NON diventa verificata.

**Razionale.** «Applicata» come marker same-path è un'euristica che manca
l'uso reale (codice prodotto in altri file); solo il modello può giudicare
l'uso concreto dal transcript — ma il suo giudizio va conservato CON le prove
e separato dall'asse epistemico, così un «verified» auto-dichiarato non
promuove mai una memoria.

**Conseguenze.** `acquired_usage` accumula storico (non sovrascrive: una
conoscenza può essere `used` in un pass e `verified` in un altro, con prove
distinte). Le evidence sono citazioni, non payload interi (dimensione limitata).
Le classificazioni nascono solo nelle riflessioni con acquisizioni pending: una
`reflect` manuale senza estratti non ne produce.

## D23 — Assimilazione per parte degli estratti multipart (fix: parti perse a metà batch)

**Problema.** `splitAcquisitions` spezza gli estratti oversize in parti
numerate (`acN.p1..pM`) che `planBatches` può distribuire su più batch; ma la
riga fonte si marcava assimilata dopo il primo batch che conteneva QUALSIASI
parte (`markSourcesAssimilated` per id base). Se un batch successivo falliva,
alla ripresa le parti incomplete non tornavano più in pending (fonte già
assimilata) → perdita permanente di documentazione.

**Correzione.** Avanzamento persistente per singola parte
(`acquired_part_progress`, schema v7): PK `(sessione, estratto, parte)` =
identificatore stabile, `INSERT OR IGNORE` = idempotenza; ogni batch committato
registra le proprie parti (`recordPartProgress`, dentro la transazione del
batch). La riga fonte si marca assimilaSolo quando TUTTE le parti
1..partsTotal hanno avanzamento (`assimilateCompleteSources`): un fallimento a
metà batch non marca la fonte, le parti incomplete tornano in pending alla
ripresa e le parti completate non vengono ripresentate (filtro
`listAssimilatedParts` prima del batching, numerazione originale `[parte k/n]`).

**Razionale.** Stesso principio di D18: il progresso avanza solo su ciò che è
stato effettivamente presentato E consolidato, per batch, atomicamente.
Identificatori stabili e idempotenza rendono la ripresa esatta e le ri-esecuzioni
innocue (ri-registrare una parte non duplica).

**Conseguenze.** Un singolo fallimento di batch non perde parti; la ripresa
ripresenta solo le incomplete. Una fonte è assimilata solo a tutte le parti
consolidate. Le righe di avanzamento si accumulano per (sessione, estratto,
parte) — dimensione limitata dalla dimensione dell'estratto.

## D24 — Finestra incrementale dal checkpoint; checkpoint onesto in troncatura (fix)

**Problema.** Il trigger calcolava la finestra come `from = totale -
contextMessages`: i messaggi fra il checkpoint persistito e la coda non
sarebbero mai stati presentati, ma il checkpoint avanzava oltre loro (perdita
silenziosa — stessa classe del bug D18, sul lato transcript). Inoltre, con la
troncatura a 100k caratteri il checkpoint avanzava al totale anche quando la
testa della finestra non era stata presentata.

**Correzione.** `from = max(0, lastReflectedCount - contextMessages)`: la
finestra comprende TUTTI i messaggi nuovi dall'ultimo checkpoint, preceduti da
una coda di contesto limitata (ri-presentata di proposito; anti-duplicazione:
contesto + retrieval). `flattenWindow` ora riporta `presentedFrom` (primo
messaggio significativo integralmente trattenuto dopo la troncatura); in
troncatura il checkpoint (`checkpointProcessedCount` e contatore del trigger)
avanza solo fino a `presentedFrom`, mai oltre i contenuti effettivamente
presentati e consolidati.

**Razionale.** Il checkpoint è un'affermazione su cosa il modello ha visto: non
deve mai coprire contenuto non presentato. Il primo pass (checkpoint 0)
presentava solo la coda e perdeva la testa: ora presenta l'intera sessione.

**Conseguenze.** Con troncatura, i pass successivi fanno scorrere la finestra
al crescere della sessione (progresso lento ma onesto, throttle incluso). Un
singolo messaggio > 100k caratteri può essere solo parzialmente riflessato:
limite intrinseco del cap, documentato. La coda di contesto è ri-presentata a
ogni pass: il modello la vede già consolidata nel contesto memorie.

## D25 — Protocollo universale: core ≠ protocollo ≠ adattatori

Le metodiche d'uso del brain sviluppate da Storming diventano patrimonio
generale dell'ecosistema, non caratteristiche esclusive di un agente:
`docs/protocol.md` definisce il contratto comportamentale (retrieval iniziale e
durante il lavoro, retrieval associativo cross-dominio, valutazione epistemica,
contributo alla memoria, gerarchie di stato) indipendente da modello, host e
framework. Storming resta il primo adattatore articolato — con il suo
comportamento esplorativo spontaneo — non il proprietario del protocollo; Build
è l'adattatore operativo (retrieval nel lavoro di programmazione, priorità
operative invariate).

Regola di separazione: **logica generale nel core, comportamento d'uso nel
protocollo, specificità di host/agente nell'adattatore**. Un nuovo agente si
integra scrivendo un adattatore o usando CLI/core API
(`docs/integrazione-esterna.md`), mai modificando il core o il protocollo.
Nessun secondo server di inferenza: reflect/consolidate usano il modello host
(plugin) o il provider configurato (`~/.brain/config.json`, openai-compat).
Unico database condiviso: nessuna compartimentazione per agente (la provenienza
tiene traccia di chi ha scritto cosa); future esigenze di isolamento richied
rebbero una decisione esplicita.

## D26 — Iniezione: macchina a stati con retry, bound ed esclusioni (fix)

**Problema.** L'iniezione del plugin usava solo il primo messaggio utente come
query e cacheava il risultato `null` come esito finale: un'SESSIONE CHE INIZIA
SU UN TOPINGIONE POCO CHIRQIVA PERDEVAVA IL RETRIEVAL PER TUTTO IL RESTO DELLA
SESSIONE (nemmeno quando il brain riempiva nel frattempo).

**Correzione** (`src/plugin/inject-state.ts`, cablaggio in `index.ts`):

- query = `buildTopicQuery`: primo messaggio utente (identità della sessione) +
  i due più recenti (topic corrente), deduplicati, cap
  `INJECTION_QUERY_MAX_CHARS = 500` (il MATCH FTS5 è un OR-join di token: query
  lunghe = rumore; oltre il limite restano i caratteri finali);
- un miss NON è cacheato: il turno successivo riprova (il db può essere cambiato
  tra un turno e l'altro) — il vuoto non blocca più le ricerche successive;
- bound: `injectionMaxSearches` (default 8, miss inclusi) e `injectionMaxUpdates`
  (default 2), opzioni del plugin validate esplicitamente;
- al cambio di topic (query ≠ `lastQuery`) nuova ricerca con `excludeIds` =
  memorie già iniettate (`SearchOptions.excludeIds`, filtra seed ed espansione):
  nessuna duplicazione incontrollata nel contesto;
- hit cacheata + query invariata → push identico a ogni turno (prefisso stabile
  per la prompt-cache del provider);
- `autoInject: false` lascia intatti i tool di retrieval esplicito: le due
  superfici restano separabili.

**Razionale.** La ricerca esplicita via tool è sempre disponibile all'agente;
l'iniezione automatica è un bonus con bound onesti, non un canale che può
inquinare il prefisso o spammare il contesto.

## D27 — CLI: `verify` e `capture`, superficie universale delle operazioni

Il protocollo richiede che QUALSIASI agente possa: registrare verifiche
(promozione/confutazione = scrittura tracciata con prove, mai automaticità) e
acquisire contenuti documentali. La CLI li espone sopra le API core esistenti
(`recordVerification`, `captureContent`), senza nuova logica:

- `verify <id> <confirm|refute|update> <sourceRef...>` — sourceRefs obbligatorie
  (la prova del verdetto), `--run` opzionale; transizioni come da D6;
- `capture --session <s> --tool <t> --kind <file|skill|url|text> --ref <r>
  [--location] [--message] [--tool-call] --content <testo|->` — dedup globale
  per hash come da D19.

Così un wrapper MCP o uno script di terze parti usa lo stesso core dei tool
`brain_*` del plugin, senza dipendere da OpenCode (guida:
`docs/integrazione-esterna.md`).

## D28 — Protocollo cognitivo condiviso: le capacità esplorative sono dell'ecosistema (fase 1 della fusione Storming)

Le capacità cognitive ed esplorative sviluppate con Storming (esplorazione
associativa, formulazione autonoma di ipotesi, pensiero critico/confutazione,
associazioni cross-domain, apprendimento dall'esperienza) diventano capacità
comuni dell'ecosistema Brain, non esclusive di un agente. Dove vive ogni regola:

- **core** — invariato: nessuna modifica a schema, tool o reflection. Le
  capacità si esercitano sulle superfici esistenti (un solo sistema di
  reflection, nessun secondo database, nessun secondo server di inferenza);
- **protocollo** (`docs/protocol.md`) — il ciclo cognitivo condiviso in 9 fasi
  (non rigido: si applicano le fasi pertinenti al compito; non ogni attività
  diventa brainstorming), le capacità esplorative A–E del metodo Storming, la
  regola «specializzazione = priorità, non limiti»;
- **adattatore OpenCode** — invariato nel codice; la superficie globale è il
  nuovo `~/.config/opencode/AGENTS.md` (posizione documentata: caricato prima
  di ogni workspace) che rende le capacità disponibili a tutti gli agenti;
- **dottrina v5** — estensione ADDITIVA del prompt di riflessione: errori con
  causa/lezione appresa, conoscenze trasferibili ad altri domini, contraddizioni
  da conservare entrambe (arco `contradicts`, nessuna cancellazione della
  conoscenza precedente). Nessuna garanzia v4 modificata: `verified` = prova +
  conferma esplicita dell'utente; nessuna promozione per ripetizione; archi
  `proposed`; parità epistemica;
- **identità degli agenti** — Storming invariato in questa fase (nessuna
  rimozione: la deduplicazione dal suo prompt è fase 2, dopo verifica).

Verifica: test comportamentali a livello core (`tests/cognitive-capabilities.
test.ts`,Plain/Build/Storming senza dipendenze host) + test con il modello
REALE configurato (`tests/real-model-reflect.test.ts`, Loom via openai-compat;
skip esplicito se non raggiungibile — mai simulazione) sulle invarianti
epistemiche (nessun `verified` senza conferma nel transcript, archi `proposed`,
provenienza registrata). Limite dichiarato: il comportamento completo di un
agente in sessione reale (caso 12 della spec) è verificato a livello di
meccanismo (AGENTS.md globale caricato per ogni workspace, iniezione per
sessione, reflection idle), non con una sessione live automatizzata.

## D29 — Derivazione dichiarata dalle acquisizioni: `sources` → `provenance.acquiredRefs` (dottrina v6)

Ogni memoria proposta dal pass di riflessione può dichiarare gli ID base degli
estratti acquisiti dai quali il contenuto deriva (campo `sources` dell'output).
La derivazione dichiarata è una dichiarazione del modello, non una verifica del
sistema: non cambia lo stato epistemico della memoria.

- **Campo separato**: i riferimenti validi sono persistiti in
  `provenance.acquiredRefs`, distinto da `provenance.sourceRefs`
  (provenienza del workflow: sessione/episodio) — le due nature sono diverse e
  non si mescolano (decisione del committente);
- **Quattro piani, mai fusi**: provenienza del workflow (`sourceRefs`),
  derivazione dichiarata (`acquiredRefs`), classificazione d'uso
  (`acquired_usage`, D22), verifiche effettive (`verifications`). Nessuno
  promuove da solo lo stato epistemico di una memoria;
- **Validazione**: gli ID sono validati contro gli estratti presentati nel
  batch (le parti `acN.pK` si mappano sulla base `acN`). Le associazioni non
  valide vengono scartate singolarmente con un warning nelle statistiche del
  run e non invalidano la reflection — a differenza delle classificazioni
  d'uso (D22), dove un id non presentato è errore hard: la derivazione è una
  dichiarazione, la classificazione è evidenza;
- **L'assenza è preferibile a un'attribuzione inventata**: se la derivazione
  non è ricostruibile il campo è omesso;
- **Recuperabilità**: `acquiredRefs` sono renderizzati da `brain_get` — la sola
  persistenza nel database non significa disponibilità al modello durante un
  ragionamento successivo;
- **`consolidate()` invariato**: conserva la provenienza degli episodi di
  conversazione (la sua `evidence` → `sourceRefs`), natura diversa dalla
  derivazione documentale.

Estensione additiva della v5: nessuna garanzia epistemica cambia. Verifica:
`tests/reflect-sources.test.ts` (fonti multiple, fonti assenti, id non validi,
acquisiti multi-parte, recuperabilità via `brain_get`, forma non valida,
contratto del prompt).