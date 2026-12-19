# brain-archive

Archivio brain cross-sessione per modelli LLM: una memoria associativa condivisa
tra progetti e sessioni dell'operatore — grafo di conoscenze con provenienza,
stati epistemici e disciplina fold-una-volta.

Ispirato a [billion-context](https://github.com/Kirk75it/billion-context)
(kernel `acp-kernel`): ne adotta il **contratto** (fold-once, id mai riutilizzati,
lineage, reversibilità, mai cancellazione fisica), non il codice — decisione
documentata in [docs/spike-kernel-reuse.md](docs/spike-kernel-reuse.md).

## Stato

Fase 0 completata: spike riuso kernel, scaffold repo, schema SQLite + migrazioni.

## Sviluppo

- Node ≥ 22.5 (`node:sqlite` integrato; sviluppato e testato su v25)
- Zero dipendenze runtime; dev: `typescript` + `@types/node`
- `npm run typecheck` — tsc --noEmit
- `npm test` — `node --test` con type stripping nativo (nessuna build)

## Documenti

- [docs/plan.md](docs/plan.md) — piano di progetto confermato (obiettivo, modello dati, fasi)
- [docs/spike-kernel-reuse.md](docs/spike-kernel-reuse.md) — decisione sul riuso di acp-kernel