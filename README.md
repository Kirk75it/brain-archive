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

Vedi [docs/plan.md](docs/plan.md) per gli obiettivi e
[docs/decisions.md](docs/decisions.md) per le decisioni architetturali (D1–D15).

## CLI

Zero dipendenze runtime; si usa con `node` direttamente (nessuna build):

```sh
node src/cli.ts status                 # statistiche del brain
node src/cli.ts search "loom npu"      # seed FTS5 + espansione BFS
node src/cli.ts get m1                 # memoria, alias, archi, verifiche
node src/cli.ts link m1 m2 "caused by" # crea un arco proposed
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

- **Iniezione** (hook `context`): al primo turno il messaggio utente diventa query
  di retrieval e il sottografo associativo viene pushato nei system part. Il testo
  è calcolato una volta per sessione e cacheato (anche il `null`): il prefisso del
  prompt resta stabile tra i turni (prompt-cache del provider).
- **Auto-riflessione** (hook `experimental.idle`): a sessione idle il transcript
  diventa memorie via `reflect()` — validate-then-write, archi `proposed`. Tre
  guardie: una riflessione per sessione alla volta (`inFlight`), throttle temporale
  (default 5 min, vale **anche** in caso di fallimento), delta messaggi (il
  contatore avanza solo a successo: un pass fallito riprova sullo stesso transcript).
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

## Sviluppo

- Node ≥ 22.5 (`node:sqlite` integrato; sviluppato e testato su v25)
- Zero dipendenze runtime; dev: `typescript` + `@types/node`
- `npm run typecheck` — tsc --noEmit
- `npm test` — `node --test` con type stripping nativo (nessuna build)

## Documenti

- [docs/plan.md](docs/plan.md) — piano di progetto confermato (obiettivo, modello dati, fasi)
- [docs/spike-kernel-reuse.md](docs/spike-kernel-reuse.md) — decisione sul riuso di acp-kernel
- [docs/doctrine.md](docs/doctrine.md) — dottrina di riflessione/consolidamento (v1)
- [docs/decisions.md](docs/decisions.md) — registro delle decisioni (D1–D15)