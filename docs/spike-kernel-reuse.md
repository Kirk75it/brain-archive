# Spike: riuso di acp-kernel — decisione

Data: 2026-12-19 · Fase 0 di brain-archive

## Domanda
Il piano di progetto sceglieva «importa acp-kernel come dipendenza per il motore di
fold». La superficie del kernel è davvero riutilizzabile per un registro di memoria?

## Evidenza (kernel v0.0.234, `D:\Progetti\billion-context\kernel`)
1. **Superficie esportata** (`kernel/src/index.ts`, ~367 righe): `createCore`/`Ports`,
   ledger a blocchi (`state.ts`, `block-ops.ts`, `decompress.ts`), ref mNNNNN (`refs.ts`),
   nudge, CCR/absorb, search BM25 in-memory (`search.ts`), content-store a hash
   (`content-store.ts`), pack di prompt (`packs.ts`, `prompts.ts`).
2. **Tutto è tipizzato su messaggi di conversazione**: `CompressionBlock`
   (`kernel/src/types.ts:68`) = span di messaggi + tier + ref + generation + attivo/non
   attivo. Il brain ha bisogno di memorie/archi/verifiche/alias con stati epistemici:
   nessuna forma dati condivisa sopravvive al port — l'adapter sarebbe più grande del
   registro stesso.
3. **Zero dipendenze runtime** (solo devDeps: typescript, tsx, prettier): importare
   sarebbe cheap, ma il valore non è nel codice.
4. **Ciò che è davvero prezioso è il contratto e i pattern**, tutti portabili in poche
   decine di righe:
   - id mai riutilizzati + contatore monotono (`allocateBlockId`/`allocateRunId` →
     `allocateId` in `src/core/schema.ts`)
   - fold una-volta reversibile: mark + lineage, mai delete
     (`deactivateBlock`/`retireBlocks` → stati `merged`/`superseded` + arco
     `supersedes`; rollback via stato arco `retracted`)
   - dottrina versionata nel repo (`compression-rules.ts`, `resolvePrompts` di
     `prompts.ts` → dottrina di riflessione versionata in `src/core/doctrine.ts`, Fase 2)
   - provenienza per-ref (`content-store.ts`: `storeOriginal`/`hashContent` →
     `sourceRefs` nel JSON di provenienza)
   - stima token (`estimateTokensFast` di `tokenize.ts` → stimatore locale ~10 righe,
     Fase 1; non vale una dipendenza)
5. **BM25 in-memory del kernel non serve**: il brain usa FTS5 `bm25()` di SQLite —
   persistente e verificato funzionante su `node:sqlite` (Node v25.2.1: FTS5 + WAL OK).

## Decisione
**Nessun import runtime di acp-kernel. Adozione a livello di contratto**: brain-archive
reimplementa la disciplina del kernel (fold-once, id stabili mai riutilizzati, lineage
transitivo, reversibilità, mai cancellazione fisica) sul proprio registro di memoria,
con zero dipendenze runtime (`node:sqlite` integrato).

Ragione: il kernel è un motore di compressione *conversazionale*; per il brain il
valore è la disciplina, non il codice. Un import letterale aggiungerebbe una
dipendenza e un adapter senza ridurre lavoro reale.

**Deviazione dall'opzione scelta**: l'opzione diceva «importa acp-kernel come
dipendenza». Lo spike documenta perché l'import letterale è controproducente; la
sostanza dell'opzione (il motore di fold con lineage e reversibilità) è preservata.
L'utente può respingere questa decisione.

## Verifiche eseguite
- `node -v` → v25.2.1; `npm -v` → 11.12.1
- `node:sqlite`: `CREATE VIRTUAL TABLE ... USING fts5` + `MATCH` con `bm25()` OK;
  `PRAGMA journal_mode=WAL` OK (statement separato — non concatenabile con CREATE)
- `kernel/package.json`: `"type": "module"`, exports `.`/`./wire`/`./panel`/`./persist`,
  zero dipendenze runtime
- Test nativo TS: Node ≥23.6 esegue `.ts` con type stripping senza flag; tsconfig usa
  `erasableSyntaxOnly` + `rewriteRelativeImportExtensions` per garantire
  compatibilità bidirezionale (node run nativo + tsc futuro)