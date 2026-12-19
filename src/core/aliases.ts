/**
 * brain-archive — alias: nomi, concetti, soprannomi → memoria.
 *
 * Gli alias sono indicizzati FTS5 (aliases_fts) e fungono da seed di retrieval.
 * In v1 sono immutabili (nessuna API di delete): contratto "mai delete
 * fisico" — una correzione aggiunge un alias nuovo, il vecchio resta traccia.
 */
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";
import { getMemory } from "./memories.ts";
import type { Alias, Memory } from "./types.ts";
import { rowToAlias } from "./types.ts";

export function addAlias(db: BrainDb, text: string, memoryId: string): Alias {
  const t = text.trim();
  if (!t) throw new Error("addAlias: testo vuoto");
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
 * Match esatto (trim + case-insensitive ASCII) per navigazione deterministica.
 * Se più alias collidono vince il più vecchio. Per il retrieval fuzzy usare
 * il seed FTS5 (search.ts), non questa funzione.
 */
export function findMemoryByAlias(db: BrainDb, text: string): Memory | null {
  const t = text.trim();
  if (!t) return null;
  const row = db
    .prepare(`SELECT memory_id FROM aliases WHERE lower(text) = lower(?) ORDER BY rowid LIMIT 1`)
    .get(t) as { memory_id: string } | undefined;
  return row ? getMemory(db, row.memory_id) : null;
}