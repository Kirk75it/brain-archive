# brain-archive

Archivio brain cross-sessione per modelli LLM: una memoria associativa condivisa
tra progetti e sessioni dell'operatore — grafo di conoscenze con provenienza,
stati epistemici e disciplina fold-una-volta.

Ispirato a [billion-context](https://github.com/Kirk75it/billion-context)
(kernel `acp-kernel`): ne adotta il **contratto** (fold-once, id mai riutilizzati,
lineage, reversibilità, mai cancellazione fisica), non il codice — decisione
documentata in [docs/spike-kernel-reuse.md](docs/spike-kernel-reuse.md).

## Stato

- **Fase 0** completata: spike riuso kernel, scaffold repo, schema SQLite + migrazioni.
- **Fase 1** completata: CRUD/lifecycle memorie, archi + traversal BFS, alias
  molti-a-molti, verifiche/lineage, retrieval FTS5 + espansione sottografo a budget.
- **Fase 2** completata: provider (host iniettabile + OpenAI-compatible),
  riflessione e consolidamento con validazione output, run log, CLI autonoma.
- **Fase 3** completata: plugin OpenCode — iniezione del sottografo associativo
  al primo turno, auto-riflessione a sessione idle (con guardie), tool
  `brain_search` / `brain_get` / `brain_link`, provider host via
  `ctx.experimental.generate` (zero configurazione).
- **Estensione D16/D17** completata: acquisizione selettiva dei contenuti tool
  (allowlist, dedup, filtro segreti, stato `applied`), riflessione incrementale
  con checkpoint persistiti (schema v4), retrieval associativo pre-riflessione e
  assimilazione degli estratti (dottrina v2).
- **Correzioni critiche** completate (revisione D16/D17): acquisizioni a batch
  con checkpoint esatto (D18), provenienza multipla degli estratti (D19,
  schema v5), query di retrieval sulla finestra recente (D20), acquisizione a
  categorie configurabili (D21), classificazione d'uso dei contenuti con
  prove (D22, schema v6, dottrina v3), avanzamento per parte degli estratti
  multipart (D23, schema v7), finestra incrementale dal checkpoint con
  checkpoint onesto in troncatura (D24).
- **Evoluzione «protocollo universale»** completata (D25–D27): il protocollo
  d'uso è patrimonio generale dell'ecosistema ([docs/protocol.md](docs/protocol.md)),
  non proprietà di un agente; iniezione con macchina a stati (retry su miss,
  bound configurabili, esclusioni anti-duplicazione); CLI con `verify`/`capture`
  come superficie universale delle operazioni epistemiche e di acquisizione;
  guida per agenti esterni ([docs/integrazione-esterna.md](docs/integrazione-esterna.md)).
- **Integrazione capacità Storming (fase 1)** completata (D28): il ciclo
  cognitivo condiviso e le capacità esplorative (esplorazione associativa,
  ipotesi autonome, critica/confutazione, associazioni cross-domain,
  apprendimento dall'esperienza) sono nel protocollo per tutti gli agenti;
  dottrina v5 (estensione additiva); AGENTS.md globale
  (`~/.config/opencode/AGENTS.md`) come superficie OpenCode; test
  comportamentali core + modello reale (Loom). Storming invariato: la
  deduplicazione dal suo prompt è fase 2.
- **Dottrina v6** completata: derivazione dichiarata dai contenuti acquisiti —
  ogni memoria può dichiarare gli ID base degli estratti dai quali deriva
  (`sources` → `provenance.acquiredRefs`, D29): provenienza dichiarata dal
  modello, validata contro il batch (associazioni non valide scartate con
  warning), recuperabile con `brain_get`; i quattro piani di provenienza non
  si mescolano mai.

Vedi [docs/plan.md](docs/plan.md) per gli obiettivi e
[docs/decisions.md](docs/decisions.md) per le decisioni architetturali (D1–D29).

## CLI

Zero dipendenze runtime; si usa con `node` direttamente (nessuna build):

```sh
node src/cli.ts status                 # statistiche del brain
node src/cli.ts search "loom npu"      # seed FTS5 + espansione BFS
node src/cli.ts get m1                 # memoria, alias, archi, verifiche
node src/cli.ts link m1 m2 "caused by" # crea un arco proposed
node src/cli.ts verify m1 confirm "sessione:s1#msg:3" # verifica tracciata (prove obbligatorie)
node src/cli.ts capture --session s1 --tool read --kind file --ref docs/x.md --content "…"
node src/cli.ts reflect --session s1 --transcript t.txt
node src/cli.ts consolidate --session s1 --episodes eps.json
```

`reflect` e `consolidate` richiedono un provider LLM: configurane uno
OpenAI-compatible in `~/.brain/config.json` (es. Loom/llama.cpp/OpenAI):

```json
{
  "provider": {
    "type": "openai-compat",
    "baseUrl": "http://localhost:8000/v1",
    "model": "tuo-modello"
  },
  "dbPath": "~/.brain/brain.db"
}
```

Dentro OpenCode il plugin (sezione seguente) usa il modello host della sessione:
nessun secondo server, nessuna chiave.

## Plugin OpenCode

Il plugin (`src/plugin/`, parte server caricabile in `plugin/`) porta il brain
dentro OpenCode:

- **Iniezione** (hook `context`): il topic della sessione (primo messaggio utente +
  i due più recenti) diventa query di retrieval e il sottografo associativo viene
  pushato nei system part. Un risultato vuoto non blocca le ricerche successive
  (retry con bound); al cambio di topic il testo si aggiorna escludendo le memorie
  già iniettate (nessuna duplicazione). Il testo cacheato tiene il prefisso del
  prompt stabile tra i turni (prompt-cache del provider).
- **Auto-riflessione** (hook `experimental.idle`): a sessione idle il transcript
  **nuovo** (finestra incrementale + coda di contesto) diventa memorie via
  `reflect()` — validate-then-write, archi `proposed`. Il pass vede anche il
  sottografo associativo recuperato dalla query della finestra recente (boost
  soft, mai esclusione) e gli estratti tool non ancora assimilati; registra
  inoltre la classificazione d'uso dei contenuti acquisiti con le prove dal
  transcript (`acquired_usage`, D22). Tre guardie: una
  riflessione per sessione alla volta (`inFlight`), throttle temporale (default
  5 min, vale **anche** in caso di fallimento), delta messaggi (il contatore
  avanza solo a successo ed è **persistito** in `reflect_checkpoints`: al
  riavvio la sessione riparte dal checkpoint, senza duplicare).
- **Acquisizione selettiva** (hook `tool.execute.after`, D16/D21): i tool delle
  categorie attive (`file-read`, `documentation`; `document-search` e
  `command-exec` opt-in) lasciano un estratto limitato in `acquired_content` —
  contenuto deduplicato globalmente per hash, provenienza per fonte in
  `acquired_source` (D19), segreti filtrati prima della persistenza;
  `edit`/`write` marcano le fonti applicate nella sessione.
- **Tool**: `brain_search` (FTS5 + espansione BFS), `brain_get` (memoria completa +
  archi), `brain_link` (proposta arco con provenienza `manual`, stato `proposed`).
- **Provider**: config `~/.brain/config.json` (openai-compat) → modello host via
  `ctx.experimental.generate` — nessun secondo server, nessuna chiave configurata.

Caricamento — voce `plugins` in `opencode.json` (globale o di progetto):

```jsonc
{
  "plugins": [
    { "package": "D:/Progetti/brain-archive/plugin", "options": { "autoReflect": true } }
  ]
}
```

oppure shim di auto-load in `.opencode/plugins/brain/index.ts`:

```ts
export { default } from "../../../brain-archive/src/plugin/index.ts";
```

Opzioni del plugin (priorità su `~/.brain/config.json`; opzioni malformate →
errore esplicito, mai default silenziosi):

| Opzione | Default | Significato |
|---|---|---|
| `dbPath` | `~/.brain/brain.db` | file del brain |
| `budgetTokens` | `2000` | budget token del rendering (iniezione e `brain_search`) |
| `autoInject` | `true` | iniezione del sottografo al primo turno |
| `autoReflect` | `true` | riflessione automatica a sessione idle |
| `reflectThrottleMs` | `300000` | intervallo minimo tra due riflessioni della stessa sessione |
| `project` | progetto OpenCode | scope di progetto delle memorie prodotte |
| `autoCapture` | `true` | acquisizione selettiva dei contenuti tool (D16/D21) |
| `captureTools` | *(nessuna)* | allowlist ESPLICITA dei tool da catturare; omessa governano le categorie |
| `captureCategories` | `file-read`, `documentation`, `file-modify` attive; `document-search`, `command-exec` disattive | configurazione per categoria: `enabled`, `maxChars`, `tools` (D21) |
| `captureMaxChars` | `4000` | limite di caratteri per estratto: default per le categorie senza limite proprio |
| `reflectMaxSeeds` | `8` | retrieval pre-riflessione: seed FTS massimi |
| `reflectMaxHops` | `2` | retrieval pre-riflessione: profondità BFS sugli archi |
| `reflectBudgetTokens` | `2000` | retrieval pre-riflessione: budget token del sottografo |
| `injectionMaxSearches` | `8` | iniezione: ricerche massime per sessione (miss inclusi) |
| `injectionMaxUpdates` | `2` | iniezione: aggiornamenti massimi da cambio topic dopo la prima iniezione |

## Privacy e provider

**Cosa resta locale.** Tutto ciò che il plugin fa col db è locale: cattura degli
estratti (categorie attive), filtraggio segreti **prima della persistenza**,
dedup globale, retrieval associativo (FTS5+BFS), tool `brain_*`, calcolo del
testo di iniezione. Il file del brain (`dbPath`, default `~/.brain/brain.db`)
non esce dalla macchina da solo.

**Cosa viene inviato al modello.** Due flussi, entrambi espliciti:

- *iniezione* (topic della sessione): il sottografo associativo recuperato localmente va
  nei system part della sessione — lo vede il modello host, presso il provider
  che la sessione host usa già;
- *riflessione/consolidamento* (`reflect`/`consolidate`, automatici a idle o
  manuali da CLI): finestra del transcript + sottografo correlato + estratti
  pending + prompt della dottrina vanno al provider configurato.

**Provider locale vs remoto.**

- dentro OpenCode si usa il **modello host della sessione** così com'è: nessun
  secondo server, nessuna chiave, **nessun provider remoto obbligatorio**;
- da CLI il provider si configura in `~/.brain/config.json` (`openai-compat`):
  `baseUrl` su localhost/LAN (Loom, llama.cpp, …) = **locale**; API cloud =
  **remoto** — in quel caso transcript ed estratti lasciano la macchina durante
  la riflessione.

**Come disattivare.** `autoCapture: false` (nessuna cattura),
`autoReflect: false` (nessuna riflessione automatica), `autoInject: false`
(nessuna iniezione); oppure non installare il plugin — la CLI `reflect`/
`consolidate` resta manuale e esplicita. Disattivando la cattura non si
generano estratti né classificazioni d'uso.

**Segreti e PII — limiti onesti.** I pattern noti di segreti (chiavi private,
`api_key=…`, bearer token, chiavi `sk-…`) fanno **scartare l'estratto prima
della persistenza**, quindi prima di qualsiasi invio al modello. Ma i filtri a
pattern **non sono una protezione completa**: PII o credenziali in formati
sconosciuti presenti nei file letti possono essere conservati e inviati.
Mitigazioni: categorie strette (`captureCategories`), limiti più bassi
(`captureMaxChars`, `captureTools`), `autoCapture: false`. Per ispezionare cosa
è conservato: `node src/cli.ts status` e una lettura diretta del db.

## Sviluppo

- Node ≥ 22.5 (`node:sqlite` integrato; sviluppato e testato su v25)
- Zero dipendenze runtime; dev: `typescript` + `@types/node`
- `npm run typecheck` — tsc --noEmit
- `npm test` — `node --test` con type stripping nativo (nessuna build)

## Documenti

- [docs/plan.md](docs/plan.md) — piano di progetto confermato (obiettivo, modello dati, fasi)
- [docs/architettura.md](docs/architettura.md) — i tre livelli: core, protocollo, adattatori
- [docs/protocol.md](docs/protocol.md) — Brain Protocol: metodologia d'uso per qualsiasi agente
- [docs/integrazione-esterna.md](docs/integrazione-esterna.md) — integrare un agente non-OpenCode (core, CLI, wrapper MCP)
- [docs/spike-kernel-reuse.md](docs/spike-kernel-reuse.md) — decisione sul riuso di acp-kernel
- [docs/doctrine.md](docs/doctrine.md) — dottrina di riflessione/consolidamento (v6)
- [docs/decisions.md](docs/decisions.md) — registro delle decisioni (D1–D29)