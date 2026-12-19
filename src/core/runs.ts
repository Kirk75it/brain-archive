/**
 * brain-archive — registro dei pass (tabella `runs`).
 *
 * Ogni riflessione/consolidamento è un `run`: tracciato da apertura a chiusura,
 * con provider, modello, esito e statistiche. Il run log è il modo in cui il
 * sistema "veda" i propri fallimenti: un run che finisce con `outcome: "error"`
 * non ha scritto nulla nel database (atomicità validate-then-write), ma resta
 * la traccia che il pass ha provato e fallito.
 */
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";
import type { Run, RunMode, RunOutcome } from "./types.ts";
import { rowToRun } from "./types.ts";

export interface StartRunInput {
  mode: RunMode;
  /** Identificativo del provider (es. `host`, `openai-compat:<model>`). */
  provider: string;
  model?: string;
}

export function startRun(db: BrainDb, input: StartRunInput): Run {
  const id = allocateId(db, "r");
  db.prepare(
    `INSERT INTO runs (id, mode, provider, model, started_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.mode, input.provider, input.model ?? null, Date.now());
  return getRun(db, id)!;
}

export interface EndRunInput {
  outcome: RunOutcome;
  stats?: Record<string, unknown>;
}

export function endRun(db: BrainDb, runId: string, input: EndRunInput): Run {
  const existing = getRun(db, runId);
  if (!existing) throw new Error(`run inesistente: ${runId}`);
  if (existing.endedAt != null) {
    throw new Error(`run già chiuso: ${runId} (outcome=${existing.outcome})`);
  }
  db.prepare(
    `UPDATE runs SET ended_at = ?, outcome = ?, stats = ? WHERE id = ?`,
  ).run(Date.now(), input.outcome, input.stats ? JSON.stringify(input.stats) : null, runId);
  return getRun(db, runId)!;
}

export function getRun(db: BrainDb, id: string): Run | null {
  const row = db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRun(row) : null;
}

export function listRuns(db: BrainDb, limit = 20): Run[] {
  const rows = db
    .prepare(`SELECT * FROM runs ORDER BY rowid DESC LIMIT ?`)
    .all(limit) as Record<string, unknown>[];
  return rows.map(rowToRun);
}