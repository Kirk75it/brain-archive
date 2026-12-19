/**
 * brain-archive — traversal BFS sul grafo degli archi.
 *
 * Default pensati per il retrieval (principio modello-giudice):
 * - attraversa archi `proposed` e `supported`: il sistema non pre-filtra per
 *   confidenza oltre il rifiuto esplicito — il modello valuta;
 * - salta le relazioni di lineage (`supersedes`, `merged-into`): descrivono
 *   fold, non associazioni tra conoscenze;
 * - non raggiunge né espande memorie inattive (`superseded`, `merged`) salvo
 *   richiesta esplicita.
 *
 * `memories` è restituito in ordine di scoperta BFS (start per primi, poi
 * hop 1, 2, …): garanzia d'ordine su cui il search basa il drop a budget.
 */
import type { BrainDb } from "./schema.ts";
import { getMemory } from "./memories.ts";
import type { Edge, EdgeDirection, EdgeStatus, Memory } from "./types.ts";
import { rowToEdge } from "./types.ts";

export interface TraverseOptions {
  /** Default 2 (piano: ≤2 salti). */
  maxHops?: number;
  /** Default `both`. */
  direction?: EdgeDirection;
  /** Default `["proposed", "supported"]`: rejected/retracted non portano traversal. */
  statuses?: EdgeStatus[];
  /** Default true: gli archi di lineage non espandono il grafo. */
  skipLineage?: boolean;
  /** Default false: superseded/merged non entrano né espandono. */
  includeInactive?: boolean;
}

export interface TraverseResult {
  /** Ordine di scoperta BFS: start per primi, poi hop 1, 2, … */
  memories: Memory[];
  /** Archi con entrambi gli estremi nel risultato, che soddisfano i filtri. */
  edges: Edge[];
  /** Distanza BFS da uno qualsiasi degli start. */
  hopOf: Map<string, number>;
  maxHopsReached: number;
}

export function traverse(
  db: BrainDb,
  startIds: string[],
  opts: TraverseOptions = {},
): TraverseResult {
  const maxHops = opts.maxHops ?? 2;
  const direction: EdgeDirection = opts.direction ?? "both";
  const statuses = opts.statuses ?? ["proposed", "supported"];
  const skipLineage = opts.skipLineage ?? true;
  const includeInactive = opts.includeInactive ?? false;

  const memories = new Map<string, Memory>();
  const hopOf = new Map<string, number>();
  const queue: string[] = [];

  for (const id of startIds) {
    if (hopOf.has(id)) continue;
    const m = getMemory(db, id);
    if (!m) continue; // start inesistente: ignorato
    hopOf.set(id, 0);
    memories.set(id, m);
    queue.push(id);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const depth = hopOf.get(current)!;
    if (depth >= maxHops) continue;
    if (statuses.length === 0) continue;

    const where: string[] = [`status IN (${statuses.map(() => "?").join(", ")})`];
    const params: (string | number)[] = [...statuses];
    if (direction === "out") {
      where.push("from_id = ?");
      params.push(current);
    } else if (direction === "in") {
      where.push("to_id = ?");
      params.push(current);
    } else {
      where.push("(from_id = ? OR to_id = ?)");
      params.push(current, current);
    }
    if (skipLineage) {
      where.push(`relation NOT IN ('supersedes', 'merged-into')`);
    }

    const rows = db
      .prepare(`SELECT * FROM edges WHERE ${where.join(" AND ")} ORDER BY rowid`)
      .all(...params) as Record<string, unknown>[];

    for (const row of rows) {
      const e = rowToEdge(row);
      const neighborId = e.fromId === current ? e.toId : e.fromId;
      if (hopOf.has(neighborId)) continue;
      const nm = getMemory(db, neighborId);
      if (!nm) continue;
      if (!includeInactive && nm.lifecycle !== "active") continue;
      hopOf.set(neighborId, depth + 1);
      memories.set(neighborId, nm);
      queue.push(neighborId);
    }
  }

  // Lista archi finale: tutti gli archi con entrambi gli estremi nel risultato
  // che soddisfano i filtri. Raccogliere gli archi durante la BFS perderebbe
  // quelli tra nodi dello stesso hop; il post-pass è completo e deterministico.
  const ids = [...memories.keys()];
  const edges: Edge[] = [];
  if (ids.length > 0 && statuses.length > 0) {
    const ph = ids.map(() => "?").join(", ");
    const sp = statuses.map(() => "?").join(", ");
    let sql = `SELECT * FROM edges WHERE from_id IN (${ph}) AND to_id IN (${ph}) AND status IN (${sp})`;
    if (skipLineage) sql += ` AND relation NOT IN ('supersedes', 'merged-into')`;
    sql += ` ORDER BY rowid`;
    const rows = db.prepare(sql).all(...ids, ...ids, ...statuses) as Record<string, unknown>[];
    for (const row of rows) edges.push(rowToEdge(row));
  }

  let maxHopsReached = 0;
  for (const h of hopOf.values()) if (h > maxHopsReached) maxHopsReached = h;

  return { memories: [...memories.values()], edges, hopOf, maxHopsReached };
}