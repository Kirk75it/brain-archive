/**
 * brain-archive — tipi condivisi del core.
 *
 * Due assi ortogonali sulle memorie (precisazione dell'operatore, 2026-12-19):
 * - `epistemic` — QUANTO è affidabile una conoscenza:
 *   observed | inferred | hypothesis | verified | disputed | refuted
 * - `lifecycle` — COSA è successo alla memoria: active | superseded | merged
 *
 * Smentita ≠ disattivazione: un tentativo fallito è un'esperienza verificata
 * e utile da conservare — una memoria `refuted` resta normalmente `active`.
 */

export type MemoryKind =
  | "experience"
  | "knowledge"
  | "outcome"
  | "error"
  | "procedure"
  | "preference";

export type EpistemicState =
  | "observed"
  | "inferred"
  | "hypothesis"
  | "verified"
  | "disputed"
  | "refuted";

export type LifecycleState = "active" | "superseded" | "merged";

export type EdgeStatus = "proposed" | "supported" | "rejected" | "retracted";

export type VerificationVerdict = "confirm" | "refute" | "update";

export type EdgeDirection = "out" | "in" | "both";

/** Provenienza su ogni scrittura (contratto dal kernel di billion-context). */
export interface Provenance {
  sessionId: string;
  sourceRefs: string[];
  /**
   * ID base degli artefatti acquisiti (`acquired_content`) dai quali il modello
   * dichiara che la memoria deriva (campo `sources` della riflessione). È una
   * derivazione **dichiarata**, non verificata: non cambia lo stato epistemico.
   * Distinta da `sourceRefs` (provenienza del workflow: sessione/episodio) e
   * dalla classificazione d'uso (`acquired_usage`). Assente quando la
   * derivazione non è ricostruibile — l'assenza è preferibile a un'attribuzione
   * inventata.
   */
  acquiredRefs?: string[];
  mode: "auto" | "manual";
  provider: string;
  runId?: string;
  capturedAt: number;
}

export interface Memory {
  id: string;
  kind: MemoryKind;
  epistemic: EpistemicState;
  lifecycle: LifecycleState;
  content: string;
  project: string | null;
  repo: string | null;
  domain: string | null;
  tags: string[];
  provenance: Provenance;
  createdAt: number;
  updatedAt: number;
}

export interface Edge {
  id: string;
  fromId: string;
  toId: string;
  /** Etichetta libera: il modello ha libertà propositiva (vocabolario suggerito in docs/plan.md). */
  relation: string;
  status: EdgeStatus;
  provenance: Provenance;
  createdAt: number;
}

export interface Alias {
  id: string;
  text: string;
  memoryId: string;
  createdAt: number;
}

export interface Verification {
  id: string;
  memoryId: string;
  verdict: VerificationVerdict;
  sourceRefs: string[];
  runId: string | null;
  createdAt: number;
}

/**
 * Relazioni di lineage: descrivono il fold di una memoria (supersede/merge),
 * non associazioni tra conoscenze. La traversal BFS le salta di default.
 */
export const LINEAGE_RELATIONS: readonly string[] = ["supersedes", "merged-into"];

export function isLineageRelation(relation: string): boolean {
  return LINEAGE_RELATIONS.includes(relation);
}

type SqlRow = Record<string, unknown>;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function num(v: unknown): number {
  return Number(v);
}

function json<T>(v: unknown): T {
  return JSON.parse(str(v)) as T;
}

export function rowToMemory(row: SqlRow): Memory {
  return {
    id: str(row["id"]),
    kind: str(row["kind"]) as MemoryKind,
    epistemic: str(row["epistemic"]) as EpistemicState,
    lifecycle: str(row["lifecycle"]) as LifecycleState,
    content: str(row["content"]),
    project: row["project"] == null ? null : str(row["project"]),
    repo: row["repo"] == null ? null : str(row["repo"]),
    domain: row["domain"] == null ? null : str(row["domain"]),
    tags: json<string[]>(row["tags"]),
    provenance: json<Provenance>(row["provenance"]),
    createdAt: num(row["created_at"]),
    updatedAt: num(row["updated_at"]),
  };
}

export function rowToEdge(row: SqlRow): Edge {
  return {
    id: str(row["id"]),
    fromId: str(row["from_id"]),
    toId: str(row["to_id"]),
    relation: str(row["relation"]),
    status: str(row["status"]) as EdgeStatus,
    provenance: json<Provenance>(row["provenance"]),
    createdAt: num(row["created_at"]),
  };
}

export function rowToAlias(row: SqlRow): Alias {
  return {
    id: str(row["id"]),
    text: str(row["text"]),
    memoryId: str(row["memory_id"]),
    createdAt: num(row["created_at"]),
  };
}

export function rowToVerification(row: SqlRow): Verification {
  return {
    id: str(row["id"]),
    memoryId: str(row["memory_id"]),
    verdict: str(row["verdict"]) as VerificationVerdict,
    sourceRefs: json<string[]>(row["source_refs"]),
    runId: row["run_id"] == null ? null : str(row["run_id"]),
    createdAt: num(row["created_at"]),
  };
}

/** Pass di riflessione/consolidamento (tabella `runs`). */
export type RunMode = "auto" | "manual";
export type RunOutcome = "ok" | "error" | "partial";

export interface Run {
  id: string;
  mode: RunMode;
  provider: string;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  outcome: RunOutcome | null;
  stats: Record<string, unknown> | null;
}

export function rowToRun(row: SqlRow): Run {
  return {
    id: str(row["id"]),
    mode: str(row["mode"]) as RunMode,
    provider: str(row["provider"]),
    model: row["model"] == null ? null : str(row["model"]),
    startedAt: num(row["started_at"]),
    endedAt: row["ended_at"] == null ? null : num(row["ended_at"]),
    outcome: row["outcome"] == null ? null : (str(row["outcome"]) as RunOutcome),
    stats: row["stats"] == null ? null : json<Record<string, unknown>>(row["stats"]),
  };
}

/** Sorgente di provenienza con watermark di consolidamento (tabella `sources`). */
export interface Source {
  id: string;
  sessionId: string;
  /** `'session'` (estendibile). */
  kind: string;
  /** Ultimo ref/seq elaborato. */
  watermark: number;
  lastProcessedAt: number | null;
}

export function rowToSource(row: SqlRow): Source {
  return {
    id: str(row["id"]),
    sessionId: str(row["session_id"]),
    kind: str(row["kind"]),
    watermark: num(row["watermark"]),
    lastProcessedAt: row["last_processed_at"] == null ? null : num(row["last_processed_at"]),
  };
}