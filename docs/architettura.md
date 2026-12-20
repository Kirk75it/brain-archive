# Architettura — tre livelli, una memoria

Brain Archive è organizzato su tre livelli con separazioni nette. La regola:
**logica generale nel core, comportamento d'uso nel protocollo, specificità di
host/agente nell'adattatore.** Un nuovo agente si integra scrivendo un
adattatore (o usando CLI/core API), mai modificando il core o il protocollo.

## 1. Core (`src/core/`) — indipendente da agenti e host

Tutta la logica, zero dipendenze runtime, nessun import da host/framework (il
core non sa cosa sia OpenCode):

- **schema** (`schema.ts`): SQLite + `node:sqlite`, migrazioni additive
  versionate (v7), id mai riutilizzati, mai cancellazione fisica;
- **memorie** (`memories.ts`, `types.ts`): tre assi ortogonali — kind
  (outcome/knowledge/procedure/preference/…), stato epistemico (observed,
  verified, inferred, hypothesis, disputed, refuted, …), lifecycle (active,
  superseded, merged, refuted, …); fold reversibile con arco di lineage;
- **archi** (`edges.ts`, `graph.ts`): etichette libere, stati controllati
  (proposed/supported/rejected), traversal BFS con lineage saltato;
- **alias** (`aliases.ts`): molti-a-molti, nessuna perdita di associazioni;
- **verifiche** (`verifications.ts`): confirm/refute/update con `sourceRefs`
  obbligatorie — transizioni tracciate, mai promotions automatiche;
- **retrieval** (`search.ts`): seed FTS5 (contenuto+alias, bm25) + espansione
  BFS a budget (drop di item interi), boost di progetto (mai esclusione),
  `excludeIds` per l'anti-duplicazione;
- **acquisizione** (`acquisition.ts`): estratti documentali dei tool, batch a
  budget con checkpoint esatto (D18), dedup globale per hash, provenienza
  multipla per fonte (D19),分类 a categorie configurabili (D21), avanzamento
  per parte (D23), classificazione d'uso con prove (D22);
- **reflect/consolidate** (`reflect.ts`, `consolidate.ts`, `doctrine.ts`):
  validate-then-write (D12), dottrina versionata (v4), checkpoint persistiti
  (D17), watermark incrementali (D13), assimilazione degli estratti;
- **provider/config/runs**: host iniettabile + openai-compat (D11), config
  `~/.brain/config.json` con errori espliciti, run log (ok ed error).

Garanzie epistemiche (inviolabili, testate in `tests/storming-epistemic.test.ts`
e `tests/protocol-universal.test.ts`): nessuna promozione automatica a
`verified`; archi `proposed` che restano tali finché una verifica tracciata non
li sostiene; la ripetizione non aumenta la certezza.

## 2. Protocollo (`docs/protocol.md`) — metodologia comune

Non è codice: è il **contratto comportamentale** per qualsiasi agente —
retrieval iniziale e durante il lavoro, retrieval associativo cross-dominio,
valutazione epistemica, contributo alla memoria, gerarchie di stato.
Independente da Storming: Storming ne è il primo adattatore articolato, non il
proprietario. Le operazioni sono mappate sulle tre superfici di accesso
(tool `brain_*`, CLI, core API).

## 3. Adattatori — superficie per host/agente

- **OpenCode** (`src/plugin/`): guscio sottile sopra il core (D14) —
  iniezione del sottografo con macchina a stati (retry su miss, bound,
  esclusioni anti-duplicazione, D26), auto-riflessione a idle con tre guardie
  (D15/D17), acquisizione selettiva (D16/D21), tool `brain_*`. Tutto testabile
  con un `Plugin.Context` fake, senza host reale.
- **CLI** (`src/cli.ts`): superficie universale per agenti con shell, script e
  wrapper MCP — `status`, `search`, `get`, `link`, `verify`, `capture`,
  `reflect`, `consolidate`; `--json` machine-readable; exit 0/1/2;
  `runCli(argv, deps)` iniettabile per i test.
- **Core API** (`src/core/index.ts`): per integrazioni dirette TypeScript
  (app desktop, servizi, plugin di altri framework).
- **Agenti esterni**: guida minima in [docs/integrazione-esterna.md](integrazione-esterna.md).

## Database

Uno solo, condiviso: `~/.brain/brain.db` (configurabile). Nessun database per
agente: la memoria è patrimonio unico dell'ecosistema; la provenienza tiene
traccia di chi (sessione, provider, modalità) ha scritto cosa. future esigenze
di isolamento/autorizzazione richiederebbero una decisione esplicita (nuova D).