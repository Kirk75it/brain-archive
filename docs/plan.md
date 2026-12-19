# Brain Archive — Piano di progetto (confermato 2026-12-19)

## Obiettivo
Un archivio brain **cross-sessione** per il modello: tutto ciò che ha fatto con
l'operatore resta disponibile tra sessioni e progetti, come memoria associativa
condivisa — non un archivio di transcript, ma un grafo di conoscenze con provenienza.

## Principi vincolanti
1. **Brain globale, tag come filtri non confini** — un unico DB; nessuna separazione
   fisica per progetto/dominio. Lo scopo è scoprire collegamenti tra conoscenze ed
   esperienze apparentemente indipendenti. Tag e metadati identificano: progetto e
   repository, dominio, tipologia di memoria, provenienza e contesto di acquisizione.
   La ricerca può partire dal progetto corrente ma ampliare autonomamente a memorie
   globali e relazioni trasversali.
2. **Retrieval selettivo** — mai caricare indiscriminatamente l'intero archivio:
   FTS5 individua i seed → il grafo segue le relazioni anche verso concetti
   lessicalmente distanti (≤2 salti) → sottografo entro budget, il modello valuta.
3. **Modello-giudice** — il sistema orchestra, il modello decide cosa è utile.
4. **Indipendenza reciproca** — modello host e modello locale usabili separatamente;
   nessun secondo server obbligatorio; provider OpenAI-compatible generico, non
   vincolato a Loom.
5. **Fold-una-volta, reversibile, mai delete fisico** — contratto ereditato da
   billion-context: id mai riutilizzati, lineage transitivo, fold = mark inattivo.
6. **Estensibilità senza premature** — `domain` è un campo metadata, non chiave di
   partizione: una futura separazione configurabile per dominio non richiederà
   migrazioni strutturali.

## Modello dati (SQLite single-file, `~/.brain/brain.db`, WAL, FTS5)

| Tabella | Contenuto |
|---|---|
| `memories` | id (mai riutilizzato), tipo, contenuto, stato epistemico, lifecycle, tag/metadata |
| `edges` | from→to, etichetta relazione libera, stato, provenienza, lineage |
| `aliases` | molti-a-molti: testo (nomi, concetti, soprannomi) ↔ memory_id; coppia (lower(text), memory_id) unica |
| `verifications` | memoria, verdetto `confirm\|refute\|update`, refs evento, run id |
| `sources` | sessioni/sorgenti con watermark di consolidamento |
| `runs` | log dei pass di riflessione/consolidamento (mode, provider, esito) |

**Tipi di memoria**: `experience | knowledge | outcome | error` (+ estensioni
`procedure`, `preference`).

**Due assi ortogonali per memoria** (separazione stato epistemico / ciclo di vita):
- *Stato epistemico* — quanto è affidabile la conoscenza:
  `observed` (visto direttamente) | `inferred` (derivato) | `hypothesis` (ipotesi) |
  `verified` (verificata da esperienza) | `disputed` (evidenze in conflitto) |
  `refuted` (smentita: resta consultabile con provenienza)
- *Ciclo di vita* — cosa è successo alla memoria: `active` | `superseded`
  (arco `supersedes` + lineage) | `merged` (fold, arco `merged-into`)
- Gli assi sono indipendenti: una memoria può essere `refuted` e restare `active`
  (un tentativo fallito è un'esperienza verificata e utile da conservare).
  Il lifecycle cambia solo tramite operazioni di fold (`supersede`/`merge`/`restore`),
  mai tramite verifiche.

**Stati degli archi** (vocabolario controllato, etichette libere):
`proposed` (associazione suggerita dal modello, non confermata) →
`supported` (supportata da esperienza/verifica; i fold la generano nativamente) /
`rejected` (respinta esplicitamente) / `retracted` (rollback di un fold o di una
riorganizzazione)

**Relazioni**: etichette libere (il modello ha libertà propositiva) con vocabolario
suggerito (`relates | part-of | caused | contradicts | example-of | verified-by |
supersedes | merged-into`); la riorganizzazione passa da archi `supersedes`, mai da
riscrittura distruttiva.

**Metadati per memoria** (filtri, non confini): `project`, `repo`, `domain`
(nullable), `tags[]`, provenienza
`{sessionId, sourceRefs[], mode: auto|manual, provider, runId, capturedAt}`.

## Retrieval
1. FTS5 su contenuto + alias → memorie seed (boost soft sul progetto corrente,
   **nessun hard filter**)
2. BFS ≤2 salti sugli archi (filtrabile per tipo), attraversa progetti e domini
3. Output: sottografo con contenuto, stato, provenienza, verifiche — entro budget
   token (config, default 2–4K)
4. Il modello valuta i collegamenti; mai troncatura aggressiva lato server

## Scrittura
- **Riflessione** (fine sessione auto col modello host, oppure CLI manuale, oppure
  provider configurato): transcript → memorie candidate + archi proposti.
  Dottrina/prompt versionata nel repo.
- **Consolidamento incrementale**: watermark per sorgente (`sources`), processa solo
  l'incremento nuovo, idempotente e riprendibile; episode→knowledge con
  fold-una-volta e arco `supersedes`.
- **Verifica**: esperienze successive confermano/smentiscono/aggiornano → catena
  `verifications` con refs.
- **Link on-demand**: il modello crea/riorganizza archi anche *durante* la
  conversazione (`brain_link`); riorganizzazione via `supersedes`, mai distruttiva.

## Livello provider
```ts
interface LlmProvider { complete(messages, opts): Promise<string> }
```
- `host` (default): SDK dell'host corrente — zero configurazione, nessun secondo server
- `openai-compat`: `{baseUrl, apiKey?, model}` in `~/.brain/config.json` — copre Loom
  su NPU e qualsiasi endpoint OpenAI-compatible
- Risoluzione: config esplicita → modello host → errore con guida.
  CLI e plugin shareano lo stesso core.

## Superficie
- **Core** `src/core/` (host-agnostic): `db`, `memories`, `graph`, `search`,
  `reflect`, `consolidate`, `provider`
- **CLI**: `brain reflect | consolidate | search | get | link | status`
- **Plugin OpenCode** (primo host): iniezione inizio sessione (subgraph dal primo
  messaggio, budget configurabile), auto-riflessione a fine sessione (disattivabile),
  tool `brain_search` / `brain_get` / `brain_link`. Dettaglio API verificato in
  implementazione: `tool.transform` + hook `session.context` e
  `session.hook("experimental.idle")` (vedi D14 in docs/decisions.md).

## Fasi di implementazione
| Fase | Contenuto | Verifica |
|---|---|---|
| **0** | Spike `acp-kernel` (docs/spike-kernel-reuse.md), scaffold repo, schema SQLite + migrazioni | typecheck verde, test schema verdi |
| **1** | Core: CRUD memorie + lifecycle, archi + traversal, alias, verifiche, FTS5 + assemblaggio sottografo | test unitari su DB in-memory |
| **2** | Provider + riflessione + consolidamento incrementale + CLI | test end-to-end con provider finto (deterministico) |
| **3** | Plugin OpenCode: hook, iniezione, tool, config | test manuale su sessione reale |
| **4** | Docs (italiano), dottrina di riflessione versionata, esempi, hardening | review |

## Esplicitamente fuori scope (ora)
Embeddings/vettori (gli archi coprono la distanza semantica), separazione fisica per
dominio, server di servizio, host multipli (OpenCode prima, gli altri dopo), GUI.