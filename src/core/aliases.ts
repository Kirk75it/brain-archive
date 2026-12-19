/**
 * brain-archive — alias: nomi, concetti, soprannomi ↔ memorie.
 *
 * Relazione MOLTI-A-MOLTI (revisione dell'operatore, 2026-12-19 — D10): lo
 * stesso testo può essere associato a più memorie — "Qwen4" o "Loom" possono
 * identificare numerose esperienze e conoscenze differenti e tutte le
 * associazioni si conservano. Una memoria può avere più alias. L'unico
 * vincolo: la coppia (alias, memoria) non si duplica — garantito dall'indice
 * UNIQUE (lower(text), memory_id) e dall'idempotenza di `addAlias`.
 *
 * Gli alias sono indicizzati FTS5 (aliases_fts) e fungono da seed di
 * retrieval: `searchSubgraph` restituisce tutte le memorie associate a un
 * testo matchato. Nessuna API di delete in v1 (contratto "mai delete
 * fisico"): una correzione aggiunge un alias nuovo, il vecchio resta traccia.
 */
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";
import { getMemory } from "./memories.ts";
import type { Alias, Memory } from "./types.ts";
import { rowToAlias, rowToMemory } from "./types.ts";

/**
 * Associa un testo a una memoria. Idempotente sulla coppia (text, memory):
 * se l'associazione esiste già (match case-insensitive, con trim) restituisce
 * la riga esistente senza duplicare. Lo stesso testo può essere associato a
 * memorie diverse (molti-a-molti).
 */
export function addAlias(db: BrainDb, text: string, memoryId: string): Alias {
  const t = text.trim();
  if (!t) throw new Error("addAlias: testo vuoto");
  const existing = db
    .prepare(`SELECT * FROM aliases WHERE lower(text) = lower(?) AND memory_id = ?`)
    .get(t, memoryId) as Record<string, unknown> | undefined;
  if (existing) return rowToAlias(existing);
  const id = allocateId(db, "a");
  db.prepare(`INSERT INTO aliases (id, text, memory_id, created_at) VALUES (?, ?, ?, ?)`).run(
    id,
    t,
    memoryId,
    Date.now(),
  );
  const row = db.prepare(`SELECT * FROM aliases WHERE id = ?`).get(id) as Record<string, unknown>;
  return rowToAlias(row);
}

export function listAliases(db: BrainDb, memoryId: string): Alias[] {
  const rows = db
    .prepare(`SELECT * FROM aliases WHERE memory_id = ? ORDER BY rowid`)
    .all(memoryId) as Record<string, unknown>[];
  return rows.map(rowToAlias);
}

/**
 * Tutte le memorie associate al testo dato (match esatto, trim +
 * case-insensitive), dalla più vecchia. Molti-a-molti: un testo può restituire
 * più memorie e nessuna va persa. Per il retrieval fuzzy usare il seed FTS5
 * (search.ts), non questa funzione.
 */
export function listMemoriesByAlias(db: BrainDb, text: string): Memory[] {
  const t = text.trim();
  if (!t) return [];
  const rows = db
    .prepare(
      `SELECT m.* FROM aliases a
       JOIN memories m ON m.id = a.memory_id
       WHERE lower(a.text) = lower(?)
       ORDER BY a.rowid`,
    )
    .all(t) as Record<string, unknown>[];
  return rows.map(rowToMemory);
}

/**
 * Compatibilità: prima memoria associata al testo (o null). Preferire
 * `listMemoriesByAlias` — questa funzione scarta volutamente le altre
 * associazioni e serve solo a navigazioni che richiedono UNA memoria.
 */
export function findMemoryByAlias(db: BrainDb, text: string): Memory | null {
  return listMemoriesByAlias(db, text)[0] ?? null;
}

/** Tutte le righe alias di un testo (tutte le memorie collegate), per debug/tooling. */
export function listAliasesByText(db: BrainDb, text: string): Alias[] {
  const t = text.trim();
  if (!t) return [];
  const rows = db
    .prepare(`SELECT * FROM aliases WHERE lower(text) = lower(?) ORDER BY rowid`)
    .all(t) as Record<string, unknown>[];
  return rows.map(rowToAlias);
}