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
 *
 * Acquisizioni a batch (issue 1): gli estratti pending oltre il budget del
 * prompt non vengono mai saltati — vengono spezzati in parti numerate e
 * presentati su più chiamate consecutive; checkpoint e scritture avanzano
 * per batch, così un errore fa ripartire il retry dal primo batch non
 * completato (idempotente e resistente ai riavvii).
 */
import type { BrainDb } from "./schema.ts";
import type { LlmProvider } from "./provider.ts";
import {
  buildReflectMessages,
  extractJsonObject,
  planBatches,
  splitAcquisitions,
  type PresentedAcquisition,
} from "./doctrine.ts";
import { endRun, startRun } from "./runs.ts";
import { createMemory } from "./memories.ts";
import { createEdge } from "./edges.ts";
import { addAlias } from "./aliases.ts";
import { listMemories } from "./memories.ts";
import { renderSubgraph, searchSubgraph } from "./search.ts";
import { listPendingAcquisitions, markSourcesAssimilated } from "./acquisition.ts";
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
   * (default false: CLI e riflessioni manuali restano invariate). Vengono
   * processati TUTTI i pending, partizionati in batch che rispettino il budget
   * del prompt; l'idempotenza viene dal checkpoint `acquisition_seq`, che
   * avanza solo per i batch presentati e consolidati con successo.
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
  /** Run dell'ultimo batch (per pass a batch singolo coincide con l'unico run). */
  runId: string;
  /** Tutti i run del pass, in ordine (uno per batch). */
  runIds: string[];
  memories: Memory[];
  edgesCreated: number;
  aliasesCreated: number;
  /** Memorie del sottografo associativo presentate al modello (0 se nessun retrieval). */
  retrievedMemories: number;
  /** Estratti acquisiti distinti assimilati in questo pass (0 se `acquisitions: false`). */
  acquisitionsProcessed: number;
  /** Batch in cui gli estratti sono stati partizionati (≥ 1: il transcript riflette sempre). */
  batches: number;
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

  const baseContext = listMemories(db, { active: true, limit: input.contextLimit ?? 8 }).map((m) => ({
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

  // Acquisizioni a batch: si recuperano tutti i pending — contenuti con
  // almeno una riga fonte NON ancora assimilata per questa sessione
  // (`acquired_source.assimilated_at`, impostata dentro la transazione di
  // scrittura) — si spezzano gli estratti oversized in parti numerate (mai
  // troncature) e si partizionano in batch che rispettino il budget del
  // prompt. Il checkpoint avanza solo sui batch effettivamente presentati E
  // consolidati: nessun contenuto viene saltato per limite di budget. Un
  // errore a metà lascia assimilazione e checkpoint all'ultimo batch
  // completato; il retry riparte dal primo batch non completato.
  const pendingAcq = input.acquisitions
    ? listPendingAcquisitions(db, sessionId, 0)
    : [];
  let batches: PresentedAcquisition[][] = planBatches(
    splitAcquisitions(
      pendingAcq.map((a) => {
        // Fonte primaria della sessione: la riga fonte non assimilata più
        // vecchia di questo contenuto (provenienza del prompt).
        const src = a.sources[0];
        return {
          id: a.id,
          seq: a.seq,
          toolName: src?.toolName ?? a.toolName,
          sourceKind: src?.sourceKind ?? a.sourceKind,
          sourceRef: src?.sourceRef ?? a.sourceRef,
          location: src ? src.location : a.location,
          status: a.status,
          content: a.content,
        };
      }),
    ),
  );
  // Senza acquisizioni il transcript va comunque riflettuto: batch singolo vuoto.
  if (batches.length === 0) batches = [[]];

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

  const runIds: string[] = [];
  const created: Memory[] = [];
  let edgesCreated = 0;
  let aliasesCreated = 0;
  let acquisitionSeq = checkpoint.acquisitionSeq;
  const assimilatedIds = new Set<string>();

  for (let bi = 0; bi < batches.length; bi += 1) {
    const batch = batches[bi]!;
    const isLast = bi === batches.length - 1;
    const run = startRun(db, { mode, provider: provider.name, model: provider.model });
    runIds.push(run.id);

    // I batch successivi vedono le memorie create nei precedenti: il modello
    // ha il materiale per non duplicare within lo stesso pass.
    const context =
      created.length === 0
        ? baseContext
        : [
            ...baseContext,
            ...created.map((m) => ({
              id: m.id,
              kind: m.kind,
              epistemic: m.epistemic,
              lifecycle: m.lifecycle,
              content: m.content,
              ...(m.tags.length > 0 ? { tags: m.tags } : {}),
              project: m.project,
            })),
          ];

    let text: string;
    try {
      text = await provider.complete(buildReflectMessages({
        transcript: input.transcript,
        context,
        project: input.project ?? undefined,
        ...(associative != null ? { associative } : {}),
        ...(batch.length > 0 ? { acquisitions: batch } : {}),
      }));
    } catch (err) {
      endRun(db, run.id, { outcome: "error", stats: { error: String(err), batch: bi + 1, batches: batches.length } });
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = extractJsonObject(text);
    } catch (err) {
      endRun(db, run.id, { outcome: "error", stats: { error: String(err), batch: bi + 1, batches: batches.length } });
      throw err;
    }

    const { memories, edges, aliases, errors } = validateReflectOutput(db, parsed);
    if (errors.length > 0) {
      endRun(db, run.id, { outcome: "error", stats: { errors, batch: bi + 1, batches: batches.length } });
      throw new Error(`reflect: output del modello non valido (batch ${bi + 1}/${batches.length}):\n- ${errors.join("\n- ")}`);
    }

    const sourceRefs = input.sourceRefs ?? [`session:${sessionId}`];
    const refMap = new Map<string, string>(); // "new:N" → id memoria creata (scope: batch)
    const batchSeq = batch.length > 0 ? Math.max(...batch.map((b) => b.seq)) : acquisitionSeq;
    let batchMemories = 0;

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
        batchMemories += 1;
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

      // Assimilazione per-singola-riga-fonte della sessione: gli estratti
      // presentati in questo batch sono marcati DENTRO la stessa transazione.
      // ROLLBACK → non assimilati → riprocessati al retry (né persi né
      // duplicati); COMMIT → definitiva.
      if (batch.length > 0) {
        markSourcesAssimilated(
          db,
          sessionId,
          [...new Set(batch.map((b) => b.baseId))],
        );
      }

      // Checkpoint di riflessione: avanza SOLO qui, dentro la stessa transazione
      // delle scritture. Un ROLLBACK lo lascia dov'era — al retry gli stessi
      // batch vengono riprocessati da puliti. `acquisition_seq` arriva al max
      // seq del batch CORRENTE (gli estratti realmente presentati e
      // consolidati qui); `processed_count` solo con l'ULTIMO batch (il
      // transcript si considera riflesso a ciclo completo). MAX() sulle due
      // colonne: un contenuto riavvolto non fa retrocedere il checkpoint.
      if (batch.length > 0 || (isLast && input.checkpointProcessedCount !== undefined)) {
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
          isLast ? (input.checkpointProcessedCount ?? checkpoint.processedCount) : checkpoint.processedCount,
          Math.max(acquisitionSeq, batchSeq),
          now,
          now,
        );
      }

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      endRun(db, run.id, { outcome: "error", stats: { error: String(err), batch: bi + 1, batches: batches.length } });
      throw err;
    }

    acquisitionSeq = Math.max(acquisitionSeq, batchSeq);
    for (const b of batch) assimilatedIds.add(b.baseId);
    edgesCreated += edges.length;
    aliasesCreated += aliases.length;
    endRun(db, run.id, {
      outcome: "ok",
      stats: {
        memoriesCreated: batchMemories,
        edgesProposed: edges.length,
        aliasesAdded: aliases.length,
        batch: bi + 1,
        batches: batches.length,
        acquisitions: batch.length,
      },
    });
  }

  const stats = {
    memoriesCreated: created.length,
    edgesProposed: edgesCreated,
    aliasesAdded: aliasesCreated,
  };
  return {
    runId: runIds[runIds.length - 1]!,
    runIds,
    memories: created,
    edgesCreated,
    aliasesCreated,
    retrievedMemories,
    acquisitionsProcessed: assimilatedIds.size,
    batches: batches.length,
    stats,
  };
}