/**
 * brain-archive — archi (associazioni) tra memorie.
 *
 * Le etichette di relazione sono libere: il modello ha libertà propositiva,
 * nessuna tassonomia rigida è imposta (vocabolario suggerito in docs/plan.md).
 * Stati dell'arco:
 * - `proposed`: associazione suggerita dal modello, non confermata
 * - `supported`: supportata da esperienza/verifica
 * - `rejected`: respinta esplicitamente
 * - `retracted`: rollback di un fold o di una riorganizzazione
 *
 * Gli id non vengono mai riutilizzati: la retrazione è uno stato, non una
 * cancellazione fisica.
 */
import type { BrainDb } from "./schema.ts";
import { allocateId } from "./schema.ts";
import type { Edge, EdgeDirection, EdgeStatus, Provenance } from "./types.ts";
import { rowToEdge } from "./types.ts";

export interface CreateEdgeInput {
  fromId: string;
  toId: string;
  /** Etichetta libera, es. `relates`, `caused`, `ha-lavorato-con`. */
  relation: string;
  provenance: Provenance;
}

/**
 * Crea un arco `proposed`. Idempotente sulla terna (from, to, relation):
 * se l'arco esiste ed è `proposed`/`supported` viene restituito invariato;
 * se è `rejected`/`retracted` viene rianimato a `proposed` con la nuova
 * provenienza (UNIQUE impedisce una seconda riga; "mai delete fisico" vieta
 * la cancellazione — la ri-proposal è una transizione di stato, l'id non
 * viene riutilizzato perché è lo stesso arco).
 */
export function createEdge(db: BrainDb, input: CreateEdgeInput): Edge {
  const relation = input.relation.trim();
  if (!relation) throw new Error("createEdge: relation vuota");
  if (input.fromId === input.toId) {
    throw new Error(`createEdge: arco su se stesso (${input.fromId})`);
  }
  const existing = db
    .prepare(`SELECT * FROM edges WHERE from_id = ? AND to_id = ? AND relation = ?`)
    .get(input.fromId, input.toId, relation) as Record<string, unknown> | undefined;
  if (existing) {
    const e = rowToEdge(existing);
    if (e.status === "proposed" || e.status === "supported") return e;
    db.prepare(`UPDATE edges SET status = 'proposed', provenance = ? WHERE id = ?`).run(
      JSON.stringify(input.provenance),
      e.id,
    );
    return getEdge(db, e.id)!;
  }
  const id = allocateId(db, "e");
  db.prepare(
    `INSERT INTO edges (id, from_id, to_id, relation, status, provenance, created_at)
     VALUES (?, ?, ?, ?, 'proposed', ?, ?)`,
  ).run(id, input.fromId, input.toId, relation, JSON.stringify(input.provenance), Date.now());
  return getEdge(db, id)!;
}

export function getEdge(db: BrainDb, id: string): Edge | null {
  const row = db.prepare(`SELECT * FROM edges WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToEdge(row) : null;
}

/**
 * Transizione di stato. Permissiva in v1 (anything → anything): le transizioni
 * critiche per il fold passano da memories.supersede/merge, che impongono
 * guardie e creano gli archi di lineage.
 */
export function setEdgeStatus(
  db: BrainDb,
  edgeId: string,
  status: EdgeStatus,
  provenance?: Provenance,
): Edge {
  const e = getEdge(db, edgeId);
  if (!e) throw new Error(`arco inesistente: ${edgeId}`);
  if (provenance) {
    db.prepare(`UPDATE edges SET status = ?, provenance = ? WHERE id = ?`).run(
      status,
      JSON.stringify(provenance),
      edgeId,
    );
  } else {
    db.prepare(`UPDATE edges SET status = ? WHERE id = ?`).run(status, edgeId);
  }
  return getEdge(db, edgeId)!;
}

export interface ListEdgesOptions {
  /** Default `both`. */
  direction?: EdgeDirection;
  /** Default: tutti gli stati. */
  statuses?: EdgeStatus[];
}

export function listEdges(db: BrainDb, memoryId: string, opts: ListEdgesOptions = {}): Edge[] {
  const direction = opts.direction ?? "both";
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (direction === "out") {
    where.push("from_id = ?");
    params.push(memoryId);
  } else if (direction === "in") {
    where.push("to_id = ?");
    params.push(memoryId);
  } else {
    where.push("(from_id = ? OR to_id = ?)");
    params.push(memoryId, memoryId);
  }
  if (opts.statuses && opts.statuses.length > 0) {
    where.push(`status IN (${opts.statuses.map(() => "?").join(", ")})`);
    params.push(...opts.statuses);
  }
  const rows = db
    .prepare(`SELECT * FROM edges WHERE ${where.join(" AND ")} ORDER BY rowid`)
    .all(...params) as Record<string, unknown>[];
  return rows.map(rowToEdge);
}