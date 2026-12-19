/**
 * brain-archive — pass di riflessione: transcript → memorie/archi/alias.
 *
 * Flusso (discipline "validate-then-write", D12):
 * 1. validazione input (nessuna scrittura senza transcript);
 * 2. apertura run (`runs`) con provider/mode;
 * 3. chiamata al provider — un errore qui chiude il run con `outcome: error`
 *    e rienvolve, senza mai scrivere nel DB;
 * 4. estrazione + validazione dell'output del modello (kind/epistemic dal
 *    vocabolario, content non vuoto, ref `new:N`/id esistenti, relation non
 *    vuota, no self-edge). Gli errori sono aggregati e riportati tutti;
 * 5. scritture in UNICA transazione: se qualcosa fallisce a metà, ROLLBACK
 *    completo e run `error` — il DB resta nello stato di prima;
 * 6. run chiuso con `outcome: ok` e statistiche.
 *
 * Gli archi nascono `proposed` (createEdge non accetta status dall'esterno):
 * il modello non si auto-certifica — la promozione a `supported` arriva da
 * verifica/esperienza, mai dalla proposta.
 */
import type { BrainDb } from "./schema.ts";
import type { LlmProvider } from "./provider.ts";
import { buildReflectMessages, extractJsonObject, type AcquiredForPrompt } from "./doctrine.ts";
import { endRun, startRun } from "./runs.ts";
import { createMemory } from "./memories.ts";
import { createEdge } from "./edges.ts";
import { addAlias } from "./aliases.ts";
import { listMemories } from "./memories.ts";
import { renderSubgraph, searchSubgraph } from "./search.ts";
import { listPendingAcquisitions } from "./acquisition.ts";
import type { EpistemicState, Memory, MemoryKind } from "./types.ts";

const KINDS: readonly string[] = [
  "experience",
  "knowledge",
  "outcome",
  "error",
  "procedure",
  "preference",
];

const EPISTEMICS: readonly string[] = [
  "observed",
  "inferred",
  "hypothesis",
  "verified",
  "disputed",
  "refuted",
];

export interface ReflectInput {
  /** Identificativo della sessione di origine (finisce in provenance e sources). */
  sessionId: string;
  /** Transcript grezzo da riflettere. */
  transcript: string;
  /** Ref evento di origine; default [`session:${sessionId}`]. */
  sourceRefs?: string[];
  project?: string | null;
  repo?: string | null;
  domain?: string | null;
  mode?: "auto" | "manual";
  /** Quante memorie recenti dare al modello come contesto (default 8). */
  contextLimit?: number;
  /**
   * Concetti della sessione per il retrieval associativo (FTS5 su contenuto+alias
   * → espansione BFS sugli archi). Assente/vuoto → nessun retrieval. Il progetto
   * è boost soft, mai esclusione: il recupero reaching anche conoscenze vecchie o
   * di altri progetti.
   */
  query?: string;
  /** Profondità e budget del retrieval associativo (default: 8 seed, 2 hop, 2000 token). */
  retrieval?: { maxSeeds?: number; maxHops?: number; budgetTokens?: number };
  /**
   * Includi i contenuti acquisiti dai tool della sessione non ancora assimilati
   * (default false: CLI e riflessioni manuali restano invariate). L'idempotenza
   * viene dal checkpoint `acquisition_seq`.
   */
  acquisitions?: boolean;
  /**
   * Se presente, il checkpoint di riflessione avanza DENTRO la stessa transazione
   * di scrittura (mai prima del completamento effettivo: un ROLLBACK lo lascia
   * dov'era e il retry riparte pulito).
   */
  checkpointProcessedCount?: number;
}

export interface ReflectResult {
  runId: string;
  memories: Memory[];
  edgesCreated: number;
  aliasesCreated: number;
  /** Memorie del sottografo associativo presentate al modello (0 se nessun retrieval). */
  retrievedMemories: number;
  /** Estratti acquisiti assimilati in questo pass (0 se `acquisitions: false`). */
  acquisitionsProcessed: number;
  stats: { memoriesCreated: number; edgesProposed: number; aliasesAdded: number };
}

export interface ReflectCheckpoint {
  /** Messaggi significativi già riflessi. */
  processedCount: number;
  /** Ultimo seq di `acquired_content` già assimilato. */
  acquisitionSeq: number;
  lastReflectedAt: number | null;
}

/** Checkpoint persistito di una sessione (default 0: mai riflessa). */
export function getReflectCheckpoint(db: BrainDb, sessionId: string): ReflectCheckpoint {
  const row = db
    .prepare(
      `SELECT processed_count, acquisition_seq, last_reflected_at
       FROM reflect_checkpoints WHERE session_id = ?`,
    )
    .get(sessionId) as
    | { processed_count: number; acquisition_seq: number; last_reflected_at: number | null }
    | undefined;
  if (!row) return { processedCount: 0, acquisitionSeq: 0, lastReflectedAt: null };
  return {
    processedCount: Number(row["processed_count"]),
    acquisitionSeq: Number(row["acquisition_seq"]),
    lastReflectedAt: row["last_reflected_at"] == null ? null : Number(row["last_reflected_at"]),
  };
}

interface RawMemory {
  kind: unknown;
  content: unknown;
  epistemic?: unknown;
  tags?: unknown;
  project?: unknown;
}

interface RawEdge {
  from: unknown;
  to: unknown;
  relation: unknown;
}

interface RawAlias {
  text: unknown;
  memory: unknown;
}

function validateReflectOutput(db: BrainDb, parsed: unknown): {
  memories: RawMemory[];
  edges: RawEdge[];
  aliases: RawAlias[];
  errors: string[];
} {
  const errors: string[] = [];
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { memories: [], edges: [], aliases: [], errors: ["output: atteso un oggetto JSON"] };
  }
  const obj = parsed as Record<string, unknown>;
  const memories = Array.isArray(obj["memories"]) ? (obj["memories"] as RawMemory[]) : [];
  const edges = Array.isArray(obj["edges"]) ? (obj["edges"] as RawEdge[]) : [];
  const aliases = Array.isArray(obj["aliases"]) ? (obj["aliases"] as RawAlias[]) : [];
  if (!Array.isArray(obj["memories"])) errors.push("output: `memories` mancante o non-array");
  if (obj["edges"] !== undefined && !Array.isArray(obj["edges"])) {
    errors.push("output: `edges` deve essere un array");
  }
  if (obj["aliases"] !== undefined && !Array.isArray(obj["aliases"])) {
    errors.push("output: `aliases` deve essere un array");
  }

  memories.forEach((m, i) => {
    if (m == null || typeof m !== "object") {
      errors.push(`memorie[${i}]: atteso un oggetto`);
      return;
    }
    if (typeof m.kind !== "string" || !KINDS.includes(m.kind)) {
      errors.push(`memorie[${i}].kind: "${String(m.kind)}" non valido (${KINDS.join("|")})`);
    }
    if (typeof m.content !== "string" || !m.content.trim()) {
      errors.push(`memorie[${i}].content: mancante o vuoto`);
    }
    if (m.epistemic !== undefined && (typeof m.epistemic !== "string" || !EPISTEMICS.includes(m.epistemic))) {
      errors.push(`memorie[${i}].epistemic: "${String(m.epistemic)}" non valido (${EPISTEMICS.join("|")})`);
    }
    if (m.tags !== undefined && !(Array.isArray(m.tags) && m.tags.every((t) => typeof t === "string"))) {
      errors.push(`memorie[${i}].tags: atteso string[]`);
    }
  });

  const n = memories.length;
  edges.forEach((e, i) => {
    if (e == null || typeof e !== "object") {
      errors.push(`edges[${i}]: atteso un oggetto`);
      return;
    }
    if (typeof e.relation !== "string" || !e.relation.trim()) {
      errors.push(`edges[${i}].relation: mancante o vuota`);
    }
    for (const [side, ref] of [["from", e.from], ["to", e.to]] as const) {
      if (typeof ref !== "string" || !ref) {
        errors.push(`edges[${i}].${side}: ref mancante`);
        continue;
      }
      if (/^new:\d+$/.test(ref)) {
        const idx = Number(ref.slice(4));
        if (idx < 0 || idx >= n) {
          errors.push(`edges[${i}].${side}: ref ${ref} fuori range (memorie: 0..${n - 1})`);
        }
      } else {
        if (db.prepare(`SELECT 1 FROM memories WHERE id = ?`).get(ref) == null) {
          errors.push(`edges[${i}].${side}: memoria inesistente: ${ref}`);
        }
      }
    }
    if (typeof e.from === "string" && e.from && e.from === e.to) {
      errors.push(`edges[${i}]: self-edge ${e.from} → ${e.to}`);
    }
  });

  aliases.forEach((a, i) => {
    if (a == null || typeof a !== "object") {
      errors.push(`aliases[${i}]: atteso un oggetto`);
      return;
    }
    if (typeof a.text !== "string" || !a.text.trim()) {
      errors.push(`aliases[${i}].text: mancante o vuoto`);
    }
    if (typeof a.memory !== "string" || !a.memory) {
      errors.push(`aliases[${i}].memory: ref mancante`);
      return;
    }
    if (/^new:\d+$/.test(a.memory)) {
      const idx = Number(a.memory.slice(4));
      if (idx < 0 || idx >= n) {
        errors.push(`aliases[${i}].memory: ref ${a.memory} fuori range (memorie: 0..${n - 1})`);
      }
    } else if (db.prepare(`SELECT 1 FROM memories WHERE id = ?`).get(a.memory) == null) {
      errors.push(`aliases[${i}].memory: memoria inesistente: ${a.memory}`);
    }
  });

  return { memories, edges, aliases, errors };
}

/**
 * Esegue il pass di riflessione. Ritorna il risultato solo a scritture
 * completate; in caso di errore (provider, validazione, scrittura) il run è
 * chiuso con `outcome: error`/`partial` e il DB non contiene scritture parziali.
 */
export async function reflect(
  db: BrainDb,
  provider: LlmProvider,
  input: ReflectInput,
): Promise<ReflectResult> {
  const sessionId = input.sessionId?.trim();
  if (!sessionId) throw new Error("reflect: sessionId obbligatorio");
  if (!input.transcript || !input.transcript.trim()) {
    throw new Error("reflect: transcript vuoto");
  }
  const mode = input.mode ?? "manual";

  const context = listMemories(db, { active: true, limit: input.contextLimit ?? 8 }).map((m) => ({
    id: m.id,
    kind: m.kind,
    epistemic: m.epistemic,
    lifecycle: m.lifecycle,
    content: m.content,
    ...(m.tags.length > 0 ? { tags: m.tags } : {}),
    project: m.project,
  }));

  // Checkpoint persistito della sessione: da qui in avanti l'idempotenza
  // (messaggi e acquisizioni) si basa su di esso, non sulla memoria del processo.
  const checkpoint = getReflectCheckpoint(db, sessionId);

  // Contenuti acquisiti dai tool non ancora assimilati (incrementale: solo
  // seq > checkpoint.acquisition_seq). Il modello decide cosa assimilare.
  let acquisitions: AcquiredForPrompt[] = [];
  let acquisitionSeq = checkpoint.acquisitionSeq;
  if (input.acquisitions) {
    const pending = listPendingAcquisitions(db, sessionId, checkpoint.acquisitionSeq);
    acquisitions = pending.map((a) => ({
      id: a.id,
      toolName: a.toolName,
      sourceKind: a.sourceKind,
      sourceRef: a.sourceRef,
      location: a.location,
      status: a.status,
      content: a.content,
    }));
    if (pending.length > 0) {
      acquisitionSeq = Math.max(...pending.map((a) => a.seq));
    }
  }

  // Retrieval associativo: FTS5 su contenuto+alias → espansione BFS sugli archi
  // del grafo. Il progetto è boost soft, mai esclusione: vengono recuperate anche
  // conoscenze vecchie, di altri progetti o lessicalmente distanti (raggiunte via
  // relazioni). Separazione netta: il sistema recupera e presenta, il modello
  // giudica cosa è pertinente (nessuna decision server-side sul significato).
  let associative: string | undefined;
  let retrievedMemories = 0;
  const query = input.query?.trim();
  if (query) {
    const sub = searchSubgraph(db, {
      query,
      ...(input.project ? { project: input.project } : {}),
      ...(input.retrieval?.maxSeeds != null ? { maxSeeds: input.retrieval.maxSeeds } : {}),
      ...(input.retrieval?.maxHops != null ? { maxHops: input.retrieval.maxHops } : {}),
      ...(input.retrieval?.budgetTokens != null
        ? { budgetTokens: input.retrieval.budgetTokens }
        : {}),
    });
    retrievedMemories = sub.seeds.length + sub.expanded.length;
    if (retrievedMemories > 0) associative = renderSubgraph(sub);
  }

  const run = startRun(db, { mode, provider: provider.name, model: provider.model });

  let text: string;
  try {
    text = await provider.complete(buildReflectMessages({
      transcript: input.transcript,
      context,
      project: input.project ?? undefined,
      ...(associative != null ? { associative } : {}),
      ...(acquisitions.length > 0 ? { acquisitions } : {}),
    }));
  } catch (err) {
    endRun(db, run.id, { outcome: "error", stats: { error: String(err) } });
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = extractJsonObject(text);
  } catch (err) {
    endRun(db, run.id, { outcome: "error", stats: { error: String(err) } });
    throw err;
  }

  const { memories, edges, aliases, errors } = validateReflectOutput(db, parsed);
  if (errors.length > 0) {
    endRun(db, run.id, { outcome: "error", stats: { errors } });
    throw new Error(`reflect: output del modello non valido:\n- ${errors.join("\n- ")}`);
  }

  const sourceRefs = input.sourceRefs ?? [`session:${sessionId}`];
  const refMap = new Map<string, string>(); // "new:N" → id memoria creata
  const created: Memory[] = [];

  db.exec("BEGIN");
  try {
    for (let i = 0; i < memories.length; i += 1) {
      const m = memories[i]!;
      const memory = createMemory(db, {
        kind: m.kind as MemoryKind,
        content: (m.content as string).trim(),
        epistemic: (m.epistemic as EpistemicState | undefined) ?? "hypothesis",
        project: input.project ?? (typeof m.project === "string" && m.project.trim() ? m.project.trim() : undefined),
        ...(input.repo != null ? { repo: input.repo } : {}),
        ...(input.domain != null ? { domain: input.domain } : {}),
        ...(Array.isArray(m.tags) && m.tags.length > 0 ? { tags: m.tags as string[] } : {}),
        provenance: {
          sessionId,
          sourceRefs,
          mode,
          provider: provider.name,
          runId: run.id,
          capturedAt: Date.now(),
        },
      });
      refMap.set(`new:${i}`, memory.id);
      created.push(memory);
    }

    for (const e of edges) {
      const fromId = typeof e.from === "string" && /^new:\d+$/.test(e.from) ? refMap.get(e.from)! : (e.from as string);
      const toId = typeof e.to === "string" && /^new:\d+$/.test(e.to) ? refMap.get(e.to)! : (e.to as string);
      createEdge(db, {
        fromId,
        toId,
        relation: (e.relation as string).trim(),
        provenance: {
          sessionId,
          sourceRefs,
          mode,
          provider: provider.name,
          runId: run.id,
          capturedAt: Date.now(),
        },
      });
    }

    for (const a of aliases) {
      const memoryId = /^new:\d+$/.test(a.memory as string) ? refMap.get(a.memory as string)! : (a.memory as string);
      addAlias(db, (a.text as string).trim(), memoryId);
    }

    // Checkpoint di riflessione: avanza SOLO qui, dentro la stessa transazione
    // delle scritture. Un ROLLBACK lo lascia dov'era — al retry le stesse
    // acquisizioni e gli stessi messaggi vengono riprocessati da puliti.
    // MAX() sulle due colonne: un contenuto riavvolto non fa retrocedere il
    // checkpoint (la reflection riemette comunque, il dedup dottrinale regge).
    if (input.checkpointProcessedCount !== undefined || input.acquisitions) {
      const now = Date.now();
      db.prepare(
        `INSERT INTO reflect_checkpoints (session_id, processed_count, acquisition_seq, last_reflected_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           processed_count = MAX(processed_count, excluded.processed_count),
           acquisition_seq = MAX(acquisition_seq, excluded.acquisition_seq),
           last_reflected_at = excluded.last_reflected_at,
           updated_at = excluded.updated_at`,
      ).run(
        sessionId,
        input.checkpointProcessedCount ?? checkpoint.processedCount,
        acquisitionSeq,
        now,
        now,
      );
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    endRun(db, run.id, { outcome: "error", stats: { error: String(err) } });
    throw err;
  }

  const stats = {
    memoriesCreated: created.length,
    edgesProposed: edges.length,
    aliasesAdded: aliases.length,
  };
  const finished = endRun(db, run.id, { outcome: "ok", stats });
  return {
    runId: finished.id,
    memories: created,
    edgesCreated: edges.length,
    aliasesCreated: aliases.length,
    retrievedMemories,
    acquisitionsProcessed: acquisitions.length,
    stats,
  };
}