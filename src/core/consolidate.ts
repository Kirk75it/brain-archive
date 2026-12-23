/**
 * brain-archive — pass di consolidamento: episodi incrementali → generalizzazioni.
 *
 * Modello incrementale e idempotente (D13):
 * - ogni fonte (sessionId) ha un `sources.watermark`: l'ultimo seq elaborato;
 * - il pass elabora SOLO gli episodi con `seq > watermark`; se non ce ne sono,
 *  esito `noop` — nessuna chiamata al modello, nessun run, nessun costo;
 * - tutte le scritture (esperienze, conoscenze, fold, watermark) avvengono in
 *  UNA transazione: un'interruzione fa ROLLBACK completo e il watermark non
 *  avanza, quindi il retry successivo riparte pulito (riprendibile);
 * - il fold su conoscenza esistente usa `supersede()`: la vecchia memoria non
 *  viene cancellata, resta leggibile per lineage (reversibile con `restore`).
 *
 * Validazione: l'output del modello è validato prima di ogni scrittura
 * (content non vuoto, epistemic dal vocabolario, ref `supersedes` risolvibili,
 * `evidence` = seq del batch corrente). Output non validato → run `error`,
 * zero scritture.
 */
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";
import { rawOutputOf, type LlmProvider } from "./provider.ts";
import { buildConsolidateMessages, extractJsonObject, JSON_OUTPUT_MAX_TOKENS } from "./doctrine.ts";
import { captureRawDiagnostic } from "./diagnostics.ts";
import { endRun, startRun } from "./runs.ts";
import { createMemory, getMemory, listMemories, supersede } from "./memories.ts";
import type { SupersedeResult } from "./memories.ts";
import { rowToSource } from "./types.ts";
import type { Memory, Source } from "./types.ts";

export const KNOWLEDGE_TAG_PREFIX = "source:";

export interface Episode {
  /** Posizione monotonica dell'episodio nella fonte (1-based). */
  seq: number;
  content: string;
}

// ---------------------------------------------------------------------------
// sources
// ---------------------------------------------------------------------------

/** Crea la sorgente se assente (idempotente) e la restituisce. */
export function ensureSource(db: BrainDb, sessionId: string, kind = "session"): Source {
  db.prepare(
    `INSERT OR IGNORE INTO sources (id, session_id, kind, watermark) VALUES (?, ?, ?, 0)`,
  ).run(allocateId(db, "s"), sessionId, kind);
  return getSource(db, sessionId)!;
}

export function getSource(db: BrainDb, sessionId: string): Source | null {
  const row = db.prepare(`SELECT * FROM sources WHERE session_id = ?`).get(sessionId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToSource(row) : null;
}

export function listSources(db: BrainDb): Source[] {
  const rows = db.prepare(`SELECT * FROM sources ORDER BY rowid`).all() as Record<string, unknown>[];
  return rows.map(rowToSource);
}

// ---------------------------------------------------------------------------
// consolidate
// ---------------------------------------------------------------------------

export interface ConsolidateInput {
  sessionId: string;
  /** Episodi della fonte (tutti, anche già elaborati: il watermark decide). */
  episodes: Episode[];
  project?: string | null;
  repo?: string | null;
  domain?: string | null;
  mode?: "auto" | "manual";
  /** Quante conoscenze consolidate dare in contesto (default 20). */
  contextLimit?: number;
}

export interface ConsolidateResult {
  /** null se `noop` (nessun run aperto). */
  runId: string | null;
  outcome: "ok" | "noop";
  watermarkFrom: number;
  watermarkTo: number;
  episodesProcessed: number;
  experiences: Memory[];
  knowledge: Memory[];
  folds: SupersedeResult[];
  stats: { experiences: number; knowledge: number; folds: number };
}

const EPISTEMICS: readonly string[] = [
  "observed",
  "inferred",
  "hypothesis",
  "verified",
  "disputed",
  "refuted",
];

interface RawKnowledge {
  content: unknown;
  epistemic?: unknown;
  supersedes?: unknown;
  evidence?: unknown;
}

function validateEpisodes(episodes: Episode[]): string[] {
  const errors: string[] = [];
  if (!Array.isArray(episodes) || episodes.length === 0) {
    errors.push("episodi: array vuoto o mancante");
    return errors;
  }
  const seen = new Set<number>();
  episodes.forEach((e, i) => {
    if (e == null || typeof e !== "object") {
      errors.push(`episodi[${i}]: atteso un oggetto`);
      return;
    }
    if (!Number.isInteger(e.seq) || e.seq < 1) {
      errors.push(`episodi[${i}].seq: atteso intero positivo, ricevuto ${String(e.seq)}`);
    } else if (seen.has(e.seq)) {
      errors.push(`episodi[${i}].seq: duplicato (${e.seq})`);
    } else {
      seen.add(e.seq);
    }
    if (typeof e.content !== "string" || !e.content.trim()) {
      errors.push(`episodi[${i}].content: mancante o vuoto`);
    }
  });
  return errors;
}

/**
 * Validazione dell'output del modello di consolidamento. Aggrega tutti gli
 * errori; i ref `supersedes` `new:N` sono verificati sull'output, quelli a id
 * esistenti sul DB (la memoria deve essere `active`).
 */
function validateConsolidateOutput(
  db: BrainDb,
  parsed: unknown,
  batchSeqs: Set<number>,
): { knowledge: RawKnowledge[]; errors: string[] } {
  const errors: string[] = [];
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { knowledge: [], errors: ["output: atteso un oggetto JSON"] };
  }
  const obj = parsed as Record<string, unknown>;
  const knowledge = Array.isArray(obj["knowledge"]) ? (obj["knowledge"] as RawKnowledge[]) : [];
  if (!Array.isArray(obj["knowledge"])) errors.push("output: `knowledge` mancante o non-array");

  knowledge.forEach((k, i) => {
    if (k == null || typeof k !== "object") {
      errors.push(`knowledge[${i}]: atteso un oggetto`);
      return;
    }
    if (typeof k.content !== "string" || !k.content.trim()) {
      errors.push(`knowledge[${i}].content: mancante o vuoto`);
    }
    if (k.epistemic !== undefined && (typeof k.epistemic !== "string" || !EPISTEMICS.includes(k.epistemic))) {
      errors.push(`knowledge[${i}].epistemic: "${String(k.epistemic)}" non valido (${EPISTEMICS.join("|")})`);
    }
    if (k.supersedes !== undefined && k.supersedes !== null) {
      const ref = k.supersedes;
      if (typeof ref !== "string" || !ref) {
        errors.push(`knowledge[${i}].supersedes: ref non valida`);
      } else if (/^new:\d+$/.test(ref)) {
        const idx = Number(ref.slice(4));
        if (idx < 0 || idx >= knowledge.length) {
          errors.push(`knowledge[${i}].supersedes: ref ${ref} fuori range (knowledge: 0..${knowledge.length - 1})`);
        }
      } else {
        const target = getMemory(db, ref);
        if (!target) {
          errors.push(`knowledge[${i}].supersedes: memoria inesistente: ${ref}`);
        } else if (target.lifecycle !== "active") {
          errors.push(`knowledge[${i}].supersedes: ${ref} non è active (lifecycle=${target.lifecycle})`);
        }
      }
    }
    if (k.evidence !== undefined) {
      if (!Array.isArray(k.evidence) || k.evidence.some((s) => !Number.isInteger(s) || (s as number) < 1)) {
        errors.push(`knowledge[${i}].evidence: atteso array di interi positivi`);
      } else {
        for (const s of k.evidence as number[]) {
          if (!batchSeqs.has(s)) {
            errors.push(`knowledge[${i}].evidence: seq ${s} fuori dal batch corrente`);
          }
        }
      }
    }
  });

  return { knowledge, errors };
}

/**
 * Esegue il pass di consolidamento su una fonte. Idempotente: rieseguito con
 * gli stessi episodi (watermark già aggiornato) → `noop` senza chiamare il
 * modello. Recuperabile: un'interruzione a metà transazione lascia il watermark
 * dove era; il retry rielabora lo stesso incremento da zero.
 */
export async function consolidate(
  db: BrainDb,
  provider: LlmProvider,
  input: ConsolidateInput,
): Promise<ConsolidateResult> {
  const sessionId = input.sessionId?.trim();
  if (!sessionId) throw new Error("consolidate: sessionId obbligatorio");
  const epErrors = validateEpisodes(input.episodes);
  if (epErrors.length > 0) {
    throw new Error(`consolidate: input non valido:\n- ${epErrors.join("\n- ")}`);
  }
  const mode = input.mode ?? "auto";
  const sorted = [...input.episodes].sort((a, b) => a.seq - b.seq);

  const source = ensureSource(db, sessionId);
  const watermarkFrom = source.watermark;
  const increment = sorted.filter((e) => e.seq > watermarkFrom);
  if (increment.length === 0) {
    return {
      runId: null,
      outcome: "noop",
      watermarkFrom,
      watermarkTo: watermarkFrom,
      episodesProcessed: 0,
      experiences: [],
      knowledge: [],
      folds: [],
      stats: { experiences: 0, knowledge: 0, folds: 0 },
    };
  }

  const existingKnowledge = listMemories(db, {
    kind: "knowledge",
    tag: `${KNOWLEDGE_TAG_PREFIX}${sessionId}`,
    active: true,
    limit: input.contextLimit ?? 20,
  }).map((m) => ({
    id: m.id,
    kind: m.kind,
    epistemic: m.epistemic,
    lifecycle: m.lifecycle,
    content: m.content,
    ...(m.tags.length > 0 ? { tags: m.tags } : {}),
    project: m.project,
  }));

  const run = startRun(db, { mode, provider: provider.name, model: provider.model });

  let text: string;
  try {
    text = await provider.complete(buildConsolidateMessages({
      sessionId,
      episodes: increment.map((e) => ({ seq: e.seq, content: e.content })),
      existingKnowledge,
      project: input.project ?? undefined,
    }), { maxTokens: JSON_OUTPUT_MAX_TOKENS });
  } catch (err) {
    // Diagnostica: output grezzo su file temporaneo locale (negli stats solo
    // il path, mai il contenuto); il troncamento rilevato dal provider arriva
    // qui tramite rawOutputOf(err), perché il testo non viene restituito.
    const raw = rawOutputOf(err);
    const rawPath = raw != null ? captureRawDiagnostic(run.id, raw) : undefined;
    endRun(db, run.id, { outcome: "error", stats: { error: String(err), ...(rawPath != null ? { rawOutput: rawPath } : {}) } });
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = extractJsonObject(text);
  } catch (err) {
    // Output malformato restituito normalmente (finish_reason=stop): il
    // grezzo è in scope, va su file temporaneo locale per la diagnostica.
    const rawPath = captureRawDiagnostic(run.id, text);
    endRun(db, run.id, { outcome: "error", stats: { error: String(err), ...(rawPath != null ? { rawOutput: rawPath } : {}) } });
    throw err;
  }

  const batchSeqs = new Set(increment.map((e) => e.seq));
  const { knowledge, errors } = validateConsolidateOutput(db, parsed, batchSeqs);
  if (errors.length > 0) {
    endRun(db, run.id, { outcome: "error", stats: { errors } });
    throw new Error(`consolidate: output del modello non valido:\n- ${errors.join("\n- ")}`);
  }

  const experiences: Memory[] = [];
  const newKnowledge: Memory[] = [];
  const folds: SupersedeResult[] = [];
  const refMap = new Map<string, string>();

  db.exec("BEGIN");
  try {
    for (const e of increment) {
      const memory = createMemory(db, {
        kind: "experience",
        content: e.content.trim(),
        epistemic: "observed",
        ...(input.project != null ? { project: input.project } : {}),
        ...(input.repo != null ? { repo: input.repo } : {}),
        ...(input.domain != null ? { domain: input.domain } : {}),
        tags: [`${KNOWLEDGE_TAG_PREFIX}${sessionId}`, `seq:${e.seq}`],
        provenance: {
          sessionId,
          sourceRefs: [`${sessionId}:${e.seq}`],
          mode,
          provider: provider.name,
          runId: run.id,
          capturedAt: Date.now(),
        },
      });
      experiences.push(memory);
    }

    for (let i = 0; i < knowledge.length; i += 1) {
      const k = knowledge[i]!;
      const evidence = Array.isArray(k.evidence) ? (k.evidence as number[]) : [];
      const memory = createMemory(db, {
        kind: "knowledge",
        content: (k.content as string).trim(),
        epistemic: (k.epistemic as Memory["epistemic"] | undefined) ?? "inferred",
        ...(input.project != null ? { project: input.project } : {}),
        ...(input.repo != null ? { repo: input.repo } : {}),
        ...(input.domain != null ? { domain: input.domain } : {}),
        tags: ["knowledge", `${KNOWLEDGE_TAG_PREFIX}${sessionId}`],
        provenance: {
          sessionId,
          sourceRefs: [
            `session:${sessionId}`,
            ...evidence.map((s) => `${sessionId}:${s}`),
          ],
          mode,
          provider: provider.name,
          runId: run.id,
          capturedAt: Date.now(),
        },
      });
      refMap.set(`new:${i}`, memory.id);
      newKnowledge.push(memory);
    }

    for (let i = 0; i < knowledge.length; i += 1) {
      const k = knowledge[i]!;
      if (k.supersedes == null) continue;
      const oldId = /^new:\d+$/.test(k.supersedes as string)
        ? refMap.get(k.supersedes as string)!
        : (k.supersedes as string);
      folds.push(supersede(db, oldId, refMap.get(`new:${i}`)!, {
        sessionId,
        sourceRefs: [
          `session:${sessionId}`,
          ...((Array.isArray(k.evidence) ? (k.evidence as number[]) : []).map((s) => `${sessionId}:${s}`)),
        ],
        mode,
        provider: provider.name,
        runId: run.id,
        capturedAt: Date.now(),
      }));
    }

    const watermarkTo = increment[increment.length - 1]!.seq;
    db.prepare(
      `UPDATE sources SET watermark = ?, last_processed_at = ? WHERE session_id = ?`,
    ).run(watermarkTo, Date.now(), sessionId);

    db.exec("COMMIT");

    const stats = { experiences: experiences.length, knowledge: newKnowledge.length, folds: folds.length };
    const finished = endRun(db, run.id, { outcome: "ok", stats });
    return {
      runId: finished.id,
      outcome: "ok",
      watermarkFrom,
      watermarkTo,
      episodesProcessed: increment.length,
      experiences,
      knowledge: newKnowledge,
      folds,
      stats,
    };
  } catch (err) {
    db.exec("ROLLBACK");
    endRun(db, run.id, { outcome: "error", stats: { error: String(err) } });
    throw err;
  }
}