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
accoppiamento fragale e porterebbe dipendenze non necessarie in un progetto a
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
lineage Future archi creati dopo la migrazione.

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
inquadrato; se esiste come `rejected`/`retracted` viene *rianimato* a `proposed`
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

**Decisione.** La ricerca (`searchSubgraph`) è entirely locale:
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
riconoscimento, non contenuto — la sua rimozione non giustifica un machinery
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
coppa previene solo la vera ridondanza (stesso alias due volte sulla stessa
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