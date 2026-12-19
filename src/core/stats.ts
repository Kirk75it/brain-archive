/**
 * brain-archive — statistiche aggregate del brain (per CLI `status` e per il
 * futuro plugin host). Conteggi puri: nessuna derivazione dall'esterno.
 */
import type { BrainDb } from "./schema.ts";

export interface ArchiveStats {
  memories: number;
  activeMemories: number;
  supersededMemories: number;
  mergedMemories: number;
  edges: number;
  proposedEdges: number;
  supportedEdges: number;
  aliases: number;
  verifications: number;
  sources: number;
  runs: number;
  lastRunAt: number | null;
}

export function archiveStats(db: BrainDb): ArchiveStats {
  const one = (sql: string): number =>
    Number((db.prepare(sql).get() as { c: number } | undefined)?.c ?? 0);
  const last = db
    .prepare(`SELECT MAX(ended_at) AS t FROM runs WHERE ended_at IS NOT NULL`)
    .get() as { t: number | null };
  return {
    memories: one(`SELECT COUNT(*) AS c FROM memories`),
    activeMemories: one(`SELECT COUNT(*) AS c FROM memories WHERE lifecycle = 'active'`),
    supersededMemories: one(`SELECT COUNT(*) AS c FROM memories WHERE lifecycle = 'superseded'`),
    mergedMemories: one(`SELECT COUNT(*) AS c FROM memories WHERE lifecycle = 'merged'`),
    edges: one(`SELECT COUNT(*) AS c FROM edges`),
    proposedEdges: one(`SELECT COUNT(*) AS c FROM edges WHERE status = 'proposed'`),
    supportedEdges: one(`SELECT COUNT(*) AS c FROM edges WHERE status = 'supported'`),
    aliases: one(`SELECT COUNT(*) AS c FROM aliases`),
    verifications: one(`SELECT COUNT(*) AS c FROM verifications`),
    sources: one(`SELECT COUNT(*) AS c FROM sources`),
    runs: one(`SELECT COUNT(*) AS c FROM runs`),
    lastRunAt: last?.t ?? null,
  };
}