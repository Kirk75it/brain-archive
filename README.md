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

Vedi [docs/plan.md](docs/plan.md) per gli obiettivi e
[docs/decisions.md](docs/decisions.md) per le decisioni architetturali (D1–D13).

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

In alternativa, l'integrazione host (plugin OpenCode, Fase 3) inietta il proprio
modello con `hostProvider(...)` — nessun secondo server necessario.

## Sviluppo

- Node ≥ 22.5 (`node:sqlite` integrato; sviluppato e testato su v25)
- Zero dipendenze runtime; dev: `typescript` + `@types/node`
- `npm run typecheck` — tsc --noEmit
- `npm test` — `node --test` con type stripping nativo (nessuna build)

## Documenti

- [docs/plan.md](docs/plan.md) — piano di progetto confermato (obiettivo, modello dati, fasi)
- [docs/spike-kernel-reuse.md](docs/spike-kernel-reuse.md) — decisione sul riuso di acp-kernel
- [docs/doctrine.md](docs/doctrine.md) — dottrina di riflessione/consolidamento (v1)
- [docs/decisions.md](docs/decisions.md) — registro delle decisioni (D1–D13)