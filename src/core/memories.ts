/**
 * brain-archive — CRUD e lifecycle delle memorie.
 *
 * Invariante: il lifecycle cambia solo tramite `supersede()`, `merge()` e
 * `restore()`, e sempre con un arco di lineage — nessuna memoria diventa
 * inattiva senza traccia. Lo stato epistemico è ortogonale: `setEpistemic()`
 * e `recordVerification()` (vedi verifications.ts) non toccano mai il lifecycle.
 *
 * Mai delete fisico: il fold = mark inattivo + arco di lineage (contratto kernel).
 */
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";
import { createEdge, setEdgeStatus } from "./edges.ts";
import type {
  Edge,
  EpistemicState,
  LifecycleState,
  Memory,
  MemoryKind,
  Provenance,
} from "./types.ts";
import { rowToMemory } from "./types.ts";

export interface CreateMemoryInput {
  kind: MemoryKind;
  content: string;
  /** Default: `observed` (visto direttamente). I pass di riflessione propongono spesso `hypothesis`. */
  epistemic?: EpistemicState;
  project?: string;
  repo?: string;
  domain?: string;
  tags?: string[];
  /** Obbligatoria: nessuna scrittura senza provenienza. */
  provenance: Provenance;
}

export interface MemoryPatch {
  content?: string;
  project?: string | null;
  repo?: string | null;
  domain?: string | null;
  tags?: string[];
}

export interface MemoryFilter {
  kind?: MemoryKind;
  epistemic?: EpistemicState;
  lifecycle?: LifecycleState;
  project?: string;
  repo?: string;
  domain?: string;
  /** Match esatto nell'array JSON `tags`. */
  tag?: string;
  /** shorthand per `lifecycle: "active"`. */
  active?: boolean;
  limit?: number;
}

export function createMemory(db: BrainDb, input: CreateMemoryInput): Memory {
  if (!input.content || !input.content.trim()) {
    throw new Error("createMemory: content vuoto");
  }
  const id = allocateId(db, "m");
  const now = Date.now();
  db.prepare(
    `INSERT INTO memories
       (id, kind, epistemic, lifecycle, content, project, repo, domain, tags, provenance, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.kind,
    input.epistemic ?? "observed",
    input.content,
    input.project ?? null,
    input.repo ?? null,
    input.domain ?? null,
    JSON.stringify(input.tags ?? []),
    JSON.stringify(input.provenance),
    now,
    now,
  );
  return getMemory(db, id)!;
}

export function getMemory(db: BrainDb, id: string): Memory | null {
  const row = db
    .prepare(`SELECT * FROM memories WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? rowToMemory(row) : null;
}

export function updateMemory(db: BrainDb, id: string, patch: MemoryPatch): Memory {
  const existing = getMemory(db, id);
  if (!existing) throw new Error(`memoria inesistente: ${id}`);
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.content !== undefined) {
    sets.push("content = ?");
    params.push(patch.content);
  }
  if (patch.project !== undefined) {
    sets.push("project = ?");
    params.push(patch.project);
  }
  if (patch.repo !== undefined) {
    sets.push("repo = ?");
    params.push(patch.repo);
  }
  if (patch.domain !== undefined) {
    sets.push("domain = ?");
    params.push(patch.domain);
  }
  if (patch.tags !== undefined) {
    sets.push("tags = ?");
    params.push(JSON.stringify(patch.tags));
  }
  if (sets.length === 0) return existing;
  sets.push("updated_at = ?");
  params.push(Date.now());
  params.push(id);
  db.prepare(`UPDATE memories SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  return getMemory(db, id)!;
}

/**
 * Aggiustamento epistemico diretto (percorso admin/modello).
 * Non tocca mai il lifecycle: smentita ≠ disattivazione.
 */
export function setEpistemic(db: BrainDb, id: string, epistemic: EpistemicState): Memory {
  const existing = getMemory(db, id);
  if (!existing) throw new Error(`memoria inesistente: ${id}`);
  db.prepare(`UPDATE memories SET epistemic = ?, updated_at = ? WHERE id = ?`).run(
    epistemic,
    Date.now(),
    id,
  );
  return getMemory(db, id)!;
}

export function listMemories(db: BrainDb, filter: MemoryFilter = {}): Memory[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.kind) {
    where.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.epistemic) {
    where.push("epistemic = ?");
    params.push(filter.epistemic);
  }
  if (filter.lifecycle) {
    where.push("lifecycle = ?");
    params.push(filter.lifecycle);
  }
  if (filter.project) {
    where.push("project = ?");
    params.push(filter.project);
  }
  if (filter.repo) {
    where.push("repo = ?");
    params.push(filter.repo);
  }
  if (filter.domain) {
    where.push("domain = ?");
    params.push(filter.domain);
  }
  if (filter.tag) {
    where.push("EXISTS (SELECT 1 FROM json_each(memories.tags) t WHERE t.value = ?)");
    params.push(filter.tag);
  }
  if (filter.active) {
    where.push(`lifecycle = 'active'`);
  }
  let sql = `SELECT * FROM memories`;
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  sql += ` ORDER BY created_at DESC, rowid DESC`;
  if (filter.limit) {
    sql += ` LIMIT ?`;
    params.push(filter.limit);
  }
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  return rows.map(rowToMemory);
}

export interface SupersedeResult {
  superseded: Memory;
  successor: Memory;
  edge: Edge;
}

/**
 * Fold per supersessione: la nuova memoria sostituisce la vecchia.
 * Crea `new -supersedes-> old` (supported) e porta old a lifecycle `superseded`.
 * Il contenuto non viene mai cancellato: old resta leggibile (lineage).
 */
export function supersede(
  db: BrainDb,
  oldId: string,
  newId: string,
  provenance: Provenance,
): SupersedeResult {
  const oldM = getMemory(db, oldId);
  if (!oldM) throw new Error(`supersede: memoria inesistente: ${oldId}`);
  const newM = getMemory(db, newId);
  if (!newM) throw new Error(`supersede: memoria inesistente: ${newId}`);
  if (oldId === newId) throw new Error("supersede: una memoria non può supersedere se stessa");
  if (oldM.lifecycle !== "active") {
    throw new Error(`supersede: ${oldId} non è active (lifecycle=${oldM.lifecycle})`);
  }
  const edge = createEdge(db, { fromId: newId, toId: oldId, relation: "supersedes", provenance });
  // L'operazione di fold è essa stessa l'evidenza: l'arco nasce 'supported'.
  const supported = setEdgeStatus(db, edge.id, "supported", provenance);
  db.prepare(`UPDATE memories SET lifecycle = 'superseded', updated_at = ? WHERE id = ?`).run(
    Date.now(),
    oldId,
  );
  return { superseded: getMemory(db, oldId)!, successor: newM, edge: supported };
}

export interface MergeResult {
  survivor: Memory;
  absorbed: Memory;
  edge: Edge;
}

/**
 * Fold per merge: il contenuto della memoria assorbita confluisce in quella
 * sopravvissuta. Crea `absorbed -merged-into-> survivor` (supported) e porta
 * absorbed a lifecycle `merged`.
 */
export function merge(
  db: BrainDb,
  survivorId: string,
  absorbedId: string,
  provenance: Provenance,
): MergeResult {
  const survivor = getMemory(db, survivorId);
  if (!survivor) throw new Error(`merge: memoria inesistente: ${survivorId}`);
  const absorbed = getMemory(db, absorbedId);
  if (!absorbed) throw new Error(`merge: memoria inesistente: ${absorbedId}`);
  if (survivorId === absorbedId) {
    throw new Error("merge: una memoria non può fondersi con se stessa");
  }
  if (survivor.lifecycle !== "active") {
    throw new Error(`merge: survivor ${survivorId} non è active (lifecycle=${survivor.lifecycle})`);
  }
  if (absorbed.lifecycle !== "active") {
    throw new Error(`merge: absorbed ${absorbedId} non è active (lifecycle=${absorbed.lifecycle})`);
  }
  const edge = createEdge(db, {
    fromId: absorbedId,
    toId: survivorId,
    relation: "merged-into",
    provenance,
  });
  // L'operazione di fold è essa stessa l'evidenza: l'arco nasce 'supported'.
  const supported = setEdgeStatus(db, edge.id, "supported", provenance);
  db.prepare(`UPDATE memories SET lifecycle = 'merged', updated_at = ? WHERE id = ?`).run(
    Date.now(),
    absorbedId,
  );
  return { survivor, absorbed: getMemory(db, absorbedId)!, edge: supported };
}

export interface RestoreResult {
  memory: Memory;
  retractedEdgeIds: string[];
}

/**
 * Annulla un fold (reversibilità del contratto fold-once): lifecycle → `active`
 * e retrazione degli archi di lineage che descrivono il fold di questa memoria:
 * - `X -supersedes-> id` (id è stata superseded da X)
 * - `id -merged-into-> X` (id è stata fusa in X)
 *
 * L'asimmetria delle direzioni deriva dalla semantica degli archi: nel supersede
 * la memoria foldata è il target, nel merge è la sorgente.
 */
export function restore(db: BrainDb, id: string): RestoreResult {
  const m = getMemory(db, id);
  if (!m) throw new Error(`restore: memoria inesistente: ${id}`);
  const rows = db
    .prepare(
      `SELECT id FROM edges
       WHERE status != 'retracted'
         AND ((to_id = ? AND relation = 'supersedes') OR (from_id = ? AND relation = 'merged-into'))`,
    )
    .all(id, id) as { id: string }[];
  const retractedEdgeIds: string[] = [];
  for (const r of rows) {
    db.prepare(`UPDATE edges SET status = 'retracted' WHERE id = ?`).run(r.id);
    retractedEdgeIds.push(r.id);
  }
  if (m.lifecycle !== "active") {
    db.prepare(`UPDATE memories SET lifecycle = 'active', updated_at = ? WHERE id = ?`).run(
      Date.now(),
      id,
    );
  }
  return { memory: getMemory(db, id)!, retractedEdgeIds };
}