/**
 * brain-archive — verifiche: la catena di evidenze su una memoria.
 *
 * Transizione verdetto → stato epistemico (il lifecycle NON viene mai toccato:
 * la smentita non disattiva — un tentativo fallito resta un'esperienza attiva):
 * - `confirm`: → `verified`; se la memoria è `refuted` → `disputed`
 *   (evidenze in conflitto: era smentita, ora confermata)
 * - `refute`: → `refuted`; se la memoria è `verified` → `disputed`
 * - `update`: nessun cambio epistemico (il contenuto passa da updateMemory)
 *
 * `disputed` marca le evidenze in conflitto da risolvere con un pass successivo
 * o a mano (setEpistemic). Ogni verdetto lascia una riga in `verifications`
 * con le source refs: la catena è l'audit trail della conoscenza.
 */
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";
import { getMemory } from "./memories.ts";
import type {
  EpistemicState,
  Memory,
  Verification,
  VerificationVerdict,
} from "./types.ts";
import { rowToVerification } from "./types.ts";

export interface RecordVerificationInput {
  memoryId: string;
  verdict: VerificationVerdict;
  /** Ref evento (sessione + messaggi) che evidenzia il verdetto. */
  sourceRefs: string[];
  runId?: string;
}

export interface RecordVerificationResult {
  verification: Verification;
  /** La memoria dopo l'aggiornamento epistemico. */
  memory: Memory;
}

function nextEpistemic(current: EpistemicState, verdict: VerificationVerdict): EpistemicState {
  switch (verdict) {
    case "confirm":
      return current === "refuted" ? "disputed" : "verified";
    case "refute":
      return current === "verified" ? "disputed" : "refuted";
    case "update":
      return current;
  }
}

export function recordVerification(
  db: BrainDb,
  input: RecordVerificationInput,
): RecordVerificationResult {
  const m = getMemory(db, input.memoryId);
  if (!m) throw new Error(`verifica: memoria inesistente: ${input.memoryId}`);
  const id = allocateId(db, "v");
  const now = Date.now();
  db.prepare(
    `INSERT INTO verifications (id, memory_id, verdict, source_refs, run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.memoryId,
    input.verdict,
    JSON.stringify(input.sourceRefs),
    input.runId ?? null,
    now,
  );
  const next = nextEpistemic(m.epistemic, input.verdict);
  if (next !== m.epistemic) {
    db.prepare(`UPDATE memories SET epistemic = ?, updated_at = ? WHERE id = ?`).run(
      next,
      now,
      input.memoryId,
    );
  }
  const vRow = db
    .prepare(`SELECT * FROM verifications WHERE id = ?`)
    .get(id) as Record<string, unknown>;
  return { verification: rowToVerification(vRow), memory: getMemory(db, input.memoryId)! };
}

/** Catena di verifiche di una memoria, in ordine cronologico. */
export function listVerifications(db: BrainDb, memoryId: string): Verification[] {
  const rows = db
    .prepare(`SELECT * FROM verifications WHERE memory_id = ? ORDER BY rowid`)
    .all(memoryId) as Record<string, unknown>[];
  return rows.map(rowToVerification);
}