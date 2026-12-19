/**
 * brain-archive — acquisizione selettiva dei contenuti dei tool (D16).
 *
 * Il plugin OpenCode cattura — tramite gli hook `tool.execute.after` reali —
 * gli estratti documentali consultati durante una sessione (file letti, skill,
 * pagine web), mai l'output completo indiscriminato dei tool. Le decisioni di
 * cosa catturare (allowlist, limiti di dimensione, filtraggio segreti) vivono
 * nel plugin (`src/plugin/capture.ts`); qui c'è solo lo storage:
 *
 * - dedup per (sessione, hash del contenuto): rileggere lo stesso file nella
 *   stessa sessione non duplica (`times_captured` conta le letture);
 * - `status` read → applied: la fonte diventa "applicata" quando nella stessa
 *   sessione un tool di edit/write opera su quel path. La verifica epistemica
 *   (read vs. verificato) resta nel lifecycle delle memorie, non qui;
 * - la riflessione incrementale legge solo i riga con seq > checkpoint
 *   (tabella `reflect_checkpoints`, gestita da `reflect()`).
 *
 * Nessun contenuto sensibile: il filtraggio è responsabilità di chi cattura,
 * ma `captureContent` rifiuta comunque content vuoto.
 */
import { createHash } from "node:crypto";
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";

export type AcquisitionSourceKind = "file" | "skill" | "url" | "text";
export type AcquisitionStatus = "read" | "applied";

export interface CaptureInput {
  sessionId: string;
  messageId?: string | null;
  toolCallId?: string | null;
  toolName: string;
  sourceKind: AcquisitionSourceKind;
  /** Path, id skill o URL della fonte originale. */
  sourceRef: string;
  /** Posizione nella fonte (es. "10-40" per offset/limit), se nota. */
  location?: string | null;
  /** Estratto già limitato di dimensione da chi cattura. */
  content: string;
}

export interface CaptureResult {
  id: string;
  /** true se il contenuto era già stato acquisito nella stessa sessione. */
  duplicate: boolean;
}

export interface AcquiredContent {
  id: string;
  /** Numerico (suffisso di `id`): ordinamento stabile per checkpoint. */
  seq: number;
  sessionId: string;
  messageId: string | null;
  toolCallId: string | null;
  toolName: string;
  sourceKind: AcquisitionSourceKind;
  sourceRef: string;
  location: string | null;
  content: string;
  status: AcquisitionStatus;
  timesCaptured: number;
  createdAt: number;
  updatedAt: number;
}

type SqlRow = Record<string, unknown>;

function str(v: unknown): string | null {
  return v == null ? null : String(v);
}

export function rowToAcquired(row: SqlRow): AcquiredContent {
  const id = String(row["id"]);
  return {
    id,
    seq: acquisitionSeq(id),
    sessionId: String(row["session_id"]),
    messageId: str(row["message_id"]),
    toolCallId: str(row["tool_call_id"]),
    toolName: String(row["tool_name"]),
    sourceKind: String(row["source_kind"]) as AcquisitionSourceKind,
    sourceRef: String(row["source_ref"]),
    location: str(row["location"]),
    content: String(row["content"]),
    status: String(row["status"]) as AcquisitionStatus,
    timesCaptured: Number(row["times_captured"]),
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
  };
}

/** Hash stabile (32 hex) usato per il dedup: non è una firma di sicurezza. */
export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 32);
}

/** Suffisso numerico di un id `acN` (0 se malformato). */
export function acquisitionSeq(id: string): number {
  const n = Number(id.slice(2));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Cattura un estratto. Dedup per (sessione, hash): una riga esistente viene
 * aggiornata (`times_captured` +1), mai duplicata.
 */
export function captureContent(db: BrainDb, input: CaptureInput): CaptureResult {
  if (!input.sessionId?.trim()) throw new Error("captureContent: sessionId obbligatorio");
  if (!input.toolName?.trim()) throw new Error("captureContent: toolName obbligatorio");
  if (!input.sourceRef?.trim()) throw new Error("captureContent: sourceRef obbligatorio");
  if (!input.content || !input.content.trim()) {
    throw new Error("captureContent: content vuoto");
  }
  const hash = hashContent(input.content);
  const now = Date.now();
  const existing = db
    .prepare(`SELECT id FROM acquired_content WHERE session_id = ? AND content_hash = ?`)
    .get(input.sessionId, hash) as { id: string } | undefined;
  if (existing) {
    db.prepare(
      `UPDATE acquired_content SET times_captured = times_captured + 1, updated_at = ? WHERE id = ?`,
    ).run(now, existing.id);
    return { id: existing.id, duplicate: true };
  }
  const id = allocateId(db, "ac");
  db.prepare(
    `INSERT INTO acquired_content
       (id, session_id, message_id, tool_call_id, tool_name, source_kind, source_ref,
        location, content, content_hash, status, times_captured, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'read', 1, ?, ?)`,
  ).run(
    id,
    input.sessionId,
    input.messageId ?? null,
    input.toolCallId ?? null,
    input.toolName,
    input.sourceKind,
    input.sourceRef,
    input.location ?? null,
    input.content,
    hash,
    now,
    now,
  );
  return { id, duplicate: false };
}

/**
 * Contenuti acquisiti della sessione non ancora assimilati dalla riflessione:
 * `seq > afterSeq`, in ordine. `afterSeq` viene dal checkpoint persistito
 * (`reflect_checkpoints.acquisition_seq`), quindi la chiamata è incrementale
 * e idempotente rispetto ai riavvii.
 */
export function listPendingAcquisitions(
  db: BrainDb,
  sessionId: string,
  afterSeq = 0,
  limit = 50,
): AcquiredContent[] {
  const rows = db
    .prepare(
      `SELECT * FROM acquired_content
       WHERE session_id = ?
         AND CAST(substr(id, 3) AS INTEGER) > ?
       ORDER BY CAST(substr(id, 3) AS INTEGER) ASC
       LIMIT ?`,
    )
    .all(sessionId, afterSeq, limit) as SqlRow[];
  return rows.map(rowToAcquired);
}

/**
 * Segna come `applied` le acquisizioni `read` della sessione sulla stessa
 * fonte (es. un tool edit/write ha operato quel path: il contenuto è stato
 * applicato, non solo letto). Ritorna quante righe ha aggiornato.
 */
export function markApplied(db: BrainDb, sessionId: string, sourceRef: string): number {
  if (!sessionId?.trim() || !sourceRef?.trim()) return 0;
  const res = db
    .prepare(
      `UPDATE acquired_content SET status = 'applied', updated_at = ?
       WHERE session_id = ? AND source_ref = ? AND status = 'read'`,
    )
    .run(Date.now(), sessionId, sourceRef);
  return Number(res.changes ?? 0);
}

/** Tutte le acquisizioni di una sessione (ispezione/CLI, non per il prompt). */
export function listAcquisitions(db: BrainDb, sessionId: string): AcquiredContent[] {
  const rows = db
    .prepare(
      `SELECT * FROM acquired_content WHERE session_id = ?
       ORDER BY CAST(substr(id, 3) AS INTEGER) ASC`,
    )
    .all(sessionId) as SqlRow[];
  return rows.map(rowToAcquired);
}