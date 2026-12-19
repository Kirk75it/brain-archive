/**
 * brain-archive — acquisizione selettiva dei contenuti dei tool (D16,
 * provenienza multipla: schema v5).
 *
 * Il plugin OpenCode cattura — tramite gli hook `tool.execute.after` reali —
 * gli estratti documentali consultati durante una sessione (file letti, skill,
 * pagine web), mai l'output completo indiscriminato dei tool. Le decisioni di
 * cosa catturare (allowlist, limiti di dimensione, filtraggio segreti) vivono
 * nel plugin (`src/plugin/capture.ts`); qui c'è solo lo storage:
 *
 * - il contenuto è deduplicato GLOBALE per hash: lo stesso estratto
 *   consultato da più file/repo/sessioni è memorizzato una sola volta in
 *   `acquired_content` (id e hash stabili), mentre tutte le provenienze sono
 *   conservate in `acquired_source` — una riga per fonte (file/URL/skill +
 *   posizione + sessione + tool + data): relazione molti-a-molti che non
 *   duplica mai i contenuti;
 * - l'assimilazione è tracciata per singola riga fonte (`assimilated_at`,
 *   impostata dentro la transazione di scrittura di `reflect()`): la
 *   riflessione incrementale è precisa e resistente ai riavvii (rollback →
 *   non assimilata → riprocessata al retry);
 * - `applied_at` sulla riga fonte: una fonte diventa "applicata" nella sua
 *   sessione quando un tool di edit/write opera su quel path. La verifica
 *   epistemica (read vs. verificato) resta nel lifecycle delle memorie, non
 *   qui, né in questo stato grezzo;
 * - la riflessione incrementale legge solo le fonti non ancora assimilate
 *   della sessione (`listPendingAcquisitions`).
 *
 * Nessun contenuto sensibile: il filtraggio è responsabilità di chi cattura,
 * ma `captureContent` rifiuta comunque content vuoto.
 */
import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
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
  /** true se il contenuto era già stato acquisito (dedup globale per hash). */
  duplicate: boolean;
}

/** Un contenuto acquisito, con la provenienza della PRIMA cattura. */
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
  /**
   * Stato della riga contenuto (aggregato globale). Per lo stato della
   * singolo sessione usare lo stato derivato di `listAcquisitions` /
   * `listPendingAcquisitions` (derivato da `acquired_source.applied_at`).
   */
  status: AcquisitionStatus;
  timesCaptured: number;
  createdAt: number;
  updatedAt: number;
}

/** Una singola provenienza di un contenuto acquisito (una per fonte/sessione). */
export interface AcquiredSource {
  id: string;
  acquisitionId: string;
  sessionId: string;
  toolName: string;
  messageId: string | null;
  toolCallId: string | null;
  sourceKind: AcquisitionSourceKind;
  sourceRef: string;
  location: string | null;
  capturedAt: number;
  /** Impostato da `markApplied`: edit/write ha operato la fonte nella sessione. */
  appliedAt: number | null;
  /** Impostato da `reflect()` dentro la transazione di scrittura (per sessione). */
  assimilatedAt: number | null;
}

/** Contenuto + fonti non ancora assimilate per la sessione interrogata. */
export interface PendingAcquisition extends AcquiredContent {
  sources: AcquiredSource[];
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

export function rowToAcquiredSource(row: SqlRow): AcquiredSource {
  return {
    id: String(row["id"]),
    acquisitionId: String(row["acquisition_id"]),
    sessionId: String(row["session_id"]),
    toolName: String(row["tool_name"]),
    messageId: str(row["message_id"]),
    toolCallId: str(row["tool_call_id"]),
    sourceKind: String(row["source_kind"]) as AcquisitionSourceKind,
    sourceRef: String(row["source_ref"]),
    location: str(row["location"]),
    capturedAt: Number(row["captured_at"]),
    appliedAt: row["applied_at"] == null ? null : Number(row["applied_at"]),
    assimilatedAt: row["assimilated_at"] == null ? null : Number(row["assimilated_at"]),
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
 * Stato per-sessione di un'acquisizione: `applied` se ALMENO UNA riga fonte
 * della sessione ha `applied_at` (edit/write su quella fonte), altrimenti
 * `read`. Lo stato "applicata" è una proprietà della coppia (contenuto,
 * sessione), mai globale: la stessa conoscenza usata in una sessione e sola
 * letta in un'altra ha stati diversi nelle due sessioni.
 */
function sessionStatus(db: BrainDb, acquisitionId: string, sessionId: string): AcquisitionStatus {
  const row = db
    .prepare(
      `SELECT 1 FROM acquired_source
       WHERE acquisition_id = ? AND session_id = ? AND applied_at IS NOT NULL
       LIMIT 1`,
    )
    .get(acquisitionId, sessionId);
  return row ? "applied" : "read";
}

/**
 * Inserisce o aggiorna la riga fonte di una cattura (la provenienza, non il
 * contenuto). Univocità: (contenuto, sessione, fonte, posizione) — rileggere
 * lo stesso file nella stessa sessione aggiorna `captured_at`, non duplica.
 */
function upsertSource(db: BrainDb, acquisitionId: string, input: CaptureInput, now: number): void {
  const location = input.location ?? null;
  const existing = db
    .prepare(
      `SELECT id FROM acquired_source
       WHERE acquisition_id = ? AND session_id = ? AND source_ref = ?
         AND IFNULL(location, '') = IFNULL(?, '')`,
    )
    .get(acquisitionId, input.sessionId, input.sourceRef, location) as { id: string } | undefined;
  if (existing) {
    db.prepare(
      `UPDATE acquired_source
       SET captured_at = ?, tool_name = ?, message_id = ?, tool_call_id = ?
       WHERE id = ?`,
    ).run(now, input.toolName, input.messageId ?? null, input.toolCallId ?? null, existing.id);
    return;
  }
  db.prepare(
    `INSERT INTO acquired_source
       (id, acquisition_id, session_id, tool_name, message_id, tool_call_id,
        source_kind, source_ref, location, captured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    allocateId(db, "as"),
    acquisitionId,
    input.sessionId,
    input.toolName,
    input.messageId ?? null,
    input.toolCallId ?? null,
    input.sourceKind,
    input.sourceRef,
    location,
    now,
  );
}

/**
 * Cattura un estratto. Dedup GLOBALE per hash del contenuto: il contenuto
 * esiste una sola volta (id stabile), ogni (sessione, fonte, posizione) è una
 * riga fonte separata. La stessa conoscenza resta così riconducibile a tutte
 * le fonti che l'hanno documentata, senza duplicazioni.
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
    .prepare(`SELECT id FROM acquired_content WHERE content_hash = ?`)
    .get(hash) as { id: string } | undefined;
  if (existing) {
    upsertSource(db, existing.id, input, now);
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
  upsertSource(db, id, input, now);
  return { id, duplicate: false };
}

/**
 * Contenuti acquisiti la cui SOME FONTE della sessione non è ancora stata
 * assimilata dalla riflessione, con le relative righe fonte non assimilate
 * (`sources`, in ordine di cattura). `limit <= 0` → nessun limite
 * (`reflect()` processa tutti i pending, a batch).
 *
 * L'idempotenza e la ripresa sono garantite da `acquired_source.assimilated_at`
 * (impostata dentro la transazione di scrittura di `reflect()`): un'interruzione
 * fa rollback dell'assimilazione → il contenuto rientra in pending al retry.
 */
export function listPendingAcquisitions(
  db: BrainDb,
  sessionId: string,
  limit = 50,
): PendingAcquisition[] {
  const rows = db
    .prepare(
      `SELECT ac.* FROM acquired_content ac
       WHERE EXISTS (
         SELECT 1 FROM acquired_source s
         WHERE s.acquisition_id = ac.id AND s.session_id = ? AND s.assimilated_at IS NULL
       )
       ORDER BY CAST(substr(ac.id, 3) AS INTEGER) ASC
       ${limit > 0 ? "LIMIT ?" : ""}`,
    )
    .all(...(limit > 0 ? [sessionId, limit] : [sessionId])) as SqlRow[];
  return rows.map((row) => {
    const ac = rowToAcquired(row);
    return {
      ...ac,
      status: sessionStatus(db, ac.id, sessionId),
      sources: listAcquisitionSources(db, ac.id, sessionId, true),
    };
  });
}

/**
 * Segna come `applied` le fonti della sessione con quella `sourceRef` (es. un
 * tool edit/write ha operato quel path: il contenuto è stato applicato, non
 * solo letto). Lo stato è per-singola-riga-fonte: le altre sessioni che hanno
 * consultato lo stesso contenuto restano `read` finché non applicano a loro
 * volta. Ritorna quante righe fonte ha aggiornato.
 */
export function markApplied(db: BrainDb, sessionId: string, sourceRef: string): number {
  if (!sessionId?.trim() || !sourceRef?.trim()) return 0;
  const now = Date.now();
  const res = db
    .prepare(
      `UPDATE acquired_source SET applied_at = ?
       WHERE session_id = ? AND source_ref = ? AND applied_at IS NULL`,
    )
    .run(now, sessionId, sourceRef);
  const changes = Number(res.changes ?? 0);
  if (changes > 0) {
    // Aggregato globale della riga contenuto (marker di ispezione; lo stato
    // per-sessione è derivato da `acquired_source.applied_at`).
    db.prepare(
      `UPDATE acquired_content SET status = 'applied', updated_at = ?
       WHERE id IN (
         SELECT acquisition_id FROM acquired_source
         WHERE session_id = ? AND source_ref = ?
       )`,
    ).run(now, sessionId, sourceRef);
  }
  return changes;
}

/**
 * Marca come assimilate le righe fonte della sessione per gli id dei contenuti
 * presentati a `reflect()`. Da chiamare DENTRO la transazione di scrittura del
 * pass: con il COMMIT l'assimilazione è definitiva (e il pending non li
 * ripropone), con il ROLLBACK no (ripresa pulita dal primo batch incompleto).
 * Ritorna quante righe ha marcato.
 */
export function markSourcesAssimilated(
  db: BrainDb,
  sessionId: string,
  acquisitionIds: readonly string[],
): number {
  if (!sessionId?.trim() || acquisitionIds.length === 0) return 0;
  const now = Date.now();
  const placeholders = acquisitionIds.map(() => "?").join(", ");
  const res = db
    .prepare(
      `UPDATE acquired_source SET assimilated_at = ?
       WHERE session_id = ? AND assimilated_at IS NULL
         AND acquisition_id IN (${placeholders})`,
    )
    .run(now, sessionId, ...acquisitionIds);
  return Number(res.changes ?? 0);
}

/**
 * Le righe fonte di un'acquisizione. Filtro opzionale `sessionId` (solo le
 * fonti di una sessione) e `unassimilatedOnly` (pending della riflessione).
 */
export function listAcquisitionSources(
  db: BrainDb,
  acquisitionId: string,
  sessionId?: string,
  unassimilatedOnly = false,
): AcquiredSource[] {
  const where = ["acquisition_id = ?"];
  const params: SQLInputValue[] = [acquisitionId];
  if (sessionId) {
    where.push("session_id = ?");
    params.push(sessionId);
  }
  if (unassimilatedOnly) where.push("assimilated_at IS NULL");
  const rows = db
    .prepare(
      `SELECT * FROM acquired_source WHERE ${where.join(" AND ")} ORDER BY captured_at ASC`,
    )
    .all(...params) as SqlRow[];
  return rows.map(rowToAcquiredSource);
}

/**
 * Tutte le acquisizioni con almeno una riga fonte della sessione (ispezione/CLI,
 * non per il prompt). Lo stato è derivato per-sessione: `applied` solo se una
 * fonte della sessione è stata marcata applicata.
 */
export function listAcquisitions(db: BrainDb, sessionId: string): AcquiredContent[] {
  const rows = db
    .prepare(
      `SELECT ac.* FROM acquired_content ac
       JOIN acquired_source s ON s.acquisition_id = ac.id
       WHERE s.session_id = ?
       GROUP BY ac.id
       ORDER BY CAST(substr(ac.id, 3) AS INTEGER) ASC`,
    )
    .all(sessionId) as SqlRow[];
  return rows.map((row) => {
    const ac = rowToAcquired(row);
    return { ...ac, status: sessionStatus(db, ac.id, sessionId) };
  });
}

/** Come un contenuto acquisito è stato usato nella sessione (criticità 5, D22). */
export type AcquisitionUsageClassification = "consulted" | "used" | "applied" | "verified";

/**
 * Una classificazione d'uso con i riferimenti alle prove che la giustificano.
 * È evidenza grezza, NON uno stato epistemico: il lifecycle delle memorie
 * resta l'unica via di promozione (D2/D6).
 */
export interface AcquisitionUsage {
  id: string;
  acquisitionId: string;
  classification: AcquisitionUsageClassification;
  /** Citazioni brevi dal transcript (obbligatorie per used/applied/verified). */
  evidence: string[];
  /** Run di riflessione che ha prodotto la classificazione (`null`: manuale). */
  runId: string | null;
  sessionId: string;
  createdAt: number;
}

function parseEvidence(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Registra la classificazione d'uso di un contenuto acquisito. Chiamata da
 * `reflect()` dentro la transazione di scrittura del batch (una riga per
 * classificazione proposta dal modello, validata prima — D12/D22). Non tocca
 * stati epistemici: è prova tracciata con run e sessione di origine.
 */
export function recordAcquisitionUsage(
  db: BrainDb,
  input: {
    acquisitionId: string;
    classification: AcquisitionUsageClassification;
    evidence: readonly string[];
    runId?: string | null;
    sessionId: string;
  },
): AcquisitionUsage {
  if (!input.acquisitionId?.trim()) {
    throw new Error("recordAcquisitionUsage: acquisitionId obbligatorio");
  }
  if (!input.sessionId?.trim()) throw new Error("recordAcquisitionUsage: sessionId obbligatorio");
  const id = allocateId(db, "au");
  const createdAt = Date.now();
  db.prepare(
    `INSERT INTO acquired_usage (id, acquisition_id, classification, evidence, run_id, session_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.acquisitionId,
    input.classification,
    JSON.stringify([...input.evidence]),
    input.runId ?? null,
    input.sessionId,
    createdAt,
  );
  return {
    id,
    acquisitionId: input.acquisitionId,
    classification: input.classification,
    evidence: [...input.evidence],
    runId: input.runId ?? null,
    sessionId: input.sessionId,
    createdAt,
  };
}

/** Storico delle classificazioni d'uso di un contenuto (dalla più vecchia). */
export function listAcquisitionUsage(db: BrainDb, acquisitionId: string): AcquisitionUsage[] {
  const rows = db
    .prepare(
      `SELECT * FROM acquired_usage WHERE acquisition_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(acquisitionId) as SqlRow[];
  return rows.map((row) => ({
    id: String(row["id"]),
    acquisitionId: String(row["acquisition_id"]),
    classification: String(row["classification"]) as AcquisitionUsageClassification,
    evidence: parseEvidence(row["evidence"]),
    runId: str(row["run_id"]),
    sessionId: String(row["session_id"]),
    createdAt: Number(row["created_at"]),
  }));
}

/** Una riga di avanzamento per parte di un estratto (scope: sessione). */
export interface PartProgressRow {
  sessionId: string;
  acquisitionId: string;
  part: number;
  partsTotal: number;
  assimilatedAt: number;
}

/**
 * Registra l'avanzamento per singola parte di un estratto (fix D23): le parti
 * di un batch committato. PK (sessione, estratto, parte) = identificatore
 * stabile, `INSERT OR IGNORE` = idempotente (ri-registrare una parte non
 * duplica né corrompe). Chiamato da `reflect()` dentro la transazione del
 * batch: ROLLBACK → nessuna parte registrata → il batch è riprocessato.
 */
export function recordPartProgress(
  db: BrainDb,
  sessionId: string,
  entries: ReadonlyArray<{ acquisitionId: string; part: number; partsTotal: number }>,
): number {
  if (!sessionId?.trim()) throw new Error("recordPartProgress: sessionId obbligatorio");
  const now = Date.now();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO acquired_part_progress
       (session_id, acquisition_id, part, parts_total, assimilated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  let inserted = 0;
  for (const e of entries) {
    const res = stmt.run(sessionId, e.acquisitionId, e.part, e.partsTotal, now);
    inserted += Number(res.changes ?? 0);
  }
  return inserted;
}

/**
 * Parti già assimilate della sessione, come chiavi `"acN.pK"`: il pass di
 * riflessione le filtra prima del batching (le parti completate non vengono
 * ripresentate; quelle incomplete sì, con la numerazione originale).
 */
export function listAssimilatedParts(db: BrainDb, sessionId: string): Set<string> {
  const rows = db
    .prepare(`SELECT acquisition_id, part FROM acquired_part_progress WHERE session_id = ?`)
    .all(sessionId) as SqlRow[];
  const out = new Set<string>();
  for (const row of rows) {
    out.add(`${String(row["acquisition_id"])}.p${Number(row["part"])}`);
  }
  return out;
}

/** Righe di avanzamento per parte di una sessione (ispezione/test). */
export function listPartProgress(db: BrainDb, sessionId: string): PartProgressRow[] {
  const rows = db
    .prepare(
      `SELECT session_id, acquisition_id, part, parts_total, assimilated_at
       FROM acquired_part_progress WHERE session_id = ?
       ORDER BY acquisition_id, part`,
    )
    .all(sessionId) as SqlRow[];
  return rows.map((row) => ({
    sessionId: String(row["session_id"]),
    acquisitionId: String(row["acquisition_id"]),
    part: Number(row["part"]),
    partsTotal: Number(row["parts_total"]),
    assimilatedAt: Number(row["assimilated_at"]),
  }));
}

/**
 * Marca assimilate le riga fonte SOLO degli estratti di cui TUTTE le parti
 * (1..partsTotal) hanno avanzamento registrato (fix D23): un fallimento a
 * metà batch NON marca la fonte — le parti incomplete tornano in pending alla
 * ripresa, quelle completate non vengono ripresentate. Una fonte è
 * completamente assimilata solo a parti tutte consolidate.
 */
export function assimilateCompleteSources(
  db: BrainDb,
  sessionId: string,
  acquisitionIds: readonly string[],
): number {
  if (!sessionId?.trim() || acquisitionIds.length === 0) return 0;
  const now = Date.now();
  let marked = 0;
  for (const acquisitionId of acquisitionIds) {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT part) AS n, MAX(parts_total) AS total
         FROM acquired_part_progress
         WHERE session_id = ? AND acquisition_id = ?`,
      )
      .get(sessionId, acquisitionId) as { n: number; total: number } | undefined;
    if (!row || Number(row.total) <= 0) continue;
    if (Number(row.n) < Number(row.total)) continue; // incompleto: non marcare
    const res = db
      .prepare(
        `UPDATE acquired_source SET assimilated_at = ?
         WHERE session_id = ? AND acquisition_id = ? AND assimilated_at IS NULL`,
      )
      .run(now, sessionId, acquisitionId);
    marked += Number(res.changes ?? 0);
  }
  return marked;
}