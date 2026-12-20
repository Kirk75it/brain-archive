/**
 * brain-archive — retrieval: seed FTS5 → espansione BFS → sottografo a budget.
 *
 * Pipeline (piano, sezione "Retrieval"):
 * 1. FTS5 su contenuto + alias → memorie seed (boost soft sul progetto
 *    corrente: ordinamento project-first, MAI hard filter — i tag sono filtri,
 *    non confini)
 * 2. BFS ≤ hop configurabili sugli archi di associazione (no lineage): si
 *    raggiungono anche concetti lessicalmente distanti connessi per relazione
 * 3. Sottografo entro budget token: si scartano item interi (mai slice del
 *    contenuto), prima gli hop più lontani, poi i seed meno ben classificati
 * 4. Il modello valuta: niente embeddings, niente troncatura aggressiva lato server.
 */
import type { BrainDb } from "./schema.ts";
import { getMemory } from "./memories.ts";
import { traverse } from "./graph.ts";
import { estimateTokens } from "./tokens.ts";
import type { Edge, Memory, MemoryKind } from "./types.ts";

export interface SearchOptions {
  query: string;
  /** Boost soft: project-first nell'ordinamento, mai esclusione. */
  project?: string;
  /** Default 8. */
  maxSeeds?: number;
  /** Default 2. */
  maxHops?: number;
  /** Default 2000. */
  budgetTokens?: number;
  /** Filtro opzionale sui seed; l'espansione non ri-filtra per kind. */
  kinds?: MemoryKind[];
  /** Default false: superseded/merged esclusi da seed ed espansione. */
  includeInactive?: boolean;
  /** Id da NON restituire (né seed né espansione): es. memorie già iniettate. */
  excludeIds?: readonly string[];
}

export type SeedSource = "content" | "alias" | "both";

export interface SeedHit {
  memory: Memory;
  /** bm25 combinato contenuto/alias: più negativo = più rilevante. */
  score: number;
  via: SeedSource;
}

export interface Subgraph {
  seeds: SeedHit[];
  /** hop ≥ 1, in ordine di scoperta BFS. */
  expanded: Memory[];
  /** Archi con entrambi gli estremi in seeds ∪ expanded. */
  edges: Edge[];
  hopOf: Map<string, number>;
  tokenEstimate: number;
  truncated: boolean;
}

/** Overhead euristico per item: intestazione, kind/epistemic/lifecycle, tags. */
const ITEM_OVERHEAD_TOKENS = 24;
/** Overhead euristico per arco nel rendering. */
const EDGE_OVERHEAD_TOKENS = 8;

/**
 * Costruisce una stringa MATCH FTS5 sicura dal testo utente: normalizzazione
 * NFD con folding degli accenti (coerente con remove_diacritics 2 dell'indice),
 * token alfanumerici, OR-join per recall — il modello valuta.
 * I caratteri di syntax FTS5 nell'input dell'utente sono neutralizzati dalla
 * citazione di ogni token.
 */
export function buildMatch(query: string): string {
  const folded = query.normalize("NFD").replace(/\p{Mn}/gu, "");
  const tokens = folded.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

function emptySubgraph(): Subgraph {
  return { seeds: [], expanded: [], edges: [], hopOf: new Map(), tokenEstimate: 0, truncated: false };
}

export function searchSubgraph(db: BrainDb, opts: SearchOptions): Subgraph {
  const match = buildMatch(opts.query);
  if (!match) return emptySubgraph();

  const maxSeeds = opts.maxSeeds ?? 8;
  const maxHops = opts.maxHops ?? 2;
  const budgetTokens = opts.budgetTokens ?? 2000;
  const includeInactive = opts.includeInactive ?? false;
  const exclude =
    opts.excludeIds && opts.excludeIds.length > 0 ? new Set(opts.excludeIds) : null;

  // 1. Seed FTS: contenuto + alias (bm25: più basso/più negativo = migliore).
  interface Agg {
    scores: number[];
    via: Set<SeedSource>;
  }
  const agg = new Map<string, Agg>();
  const contentRows = db
    .prepare(
      `SELECT m.id AS id, bm25(memories_fts) AS score
       FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
       WHERE memories_fts MATCH ?`,
    )
    .all(match) as { id: string; score: number }[];
  for (const r of contentRows) {
    const a = agg.get(r.id) ?? { scores: [], via: new Set<SeedSource>() };
    a.scores.push(Number(r.score));
    a.via.add("content");
    agg.set(r.id, a);
  }
  const aliasRows = db
    .prepare(
      `SELECT m.id AS id, bm25(aliases_fts) AS score
       FROM aliases_fts f JOIN aliases a ON a.rowid = f.rowid
       JOIN memories m ON m.id = a.memory_id
       WHERE aliases_fts MATCH ?`,
    )
    .all(match) as { id: string; score: number }[];
  for (const r of aliasRows) {
    const a = agg.get(r.id) ?? { scores: [], via: new Set<SeedSource>() };
    a.scores.push(Number(r.score));
    a.via.add("alias");
    agg.set(r.id, a);
  }

  // 2. Carica, filtra (lifecycle, kind), classifica.
  let seeds: SeedHit[] = [];
  for (const [id, a] of agg) {
    const m = getMemory(db, id);
    if (!m) continue;
    if (!includeInactive && m.lifecycle !== "active") continue;
    if (opts.kinds && opts.kinds.length > 0 && !opts.kinds.includes(m.kind)) continue;
    if (exclude && exclude.has(id)) continue;
    const via: SeedSource =
      a.via.has("content") && a.via.has("alias")
        ? "both"
        : a.via.has("alias")
          ? "alias"
          : "content";
    seeds.push({ memory: m, score: Math.min(...a.scores), via });
  }
  seeds.sort((x, y) => {
    if (opts.project) {
      const px = x.memory.project === opts.project ? 0 : 1;
      const py = y.memory.project === opts.project ? 0 : 1;
      if (px !== py) return px - py;
    }
    if (x.score !== y.score) return x.score - y.score;
    return x.memory.id.localeCompare(y.memory.id);
  });
  seeds = seeds.slice(0, maxSeeds);
  if (seeds.length === 0) return emptySubgraph();

  // 3. Espansione BFS sugli archi di associazione (lineage saltato).
  const seedIds = new Set(seeds.map((s) => s.memory.id));
  const tr = traverse(db, [...seedIds], { maxHops, includeInactive, skipLineage: true });
  const expanded = tr.memories.filter((m) => !seedIds.has(m.id) && !(exclude && exclude.has(m.id)));

  // 4. Budget: drop di item interi dalla coda (prima gli hop più lontani,
  //    poi i seed meno ben classificati). Il contenuto non viene mai sliceato.
  interface Item {
    memory: Memory;
    hop: number;
  }
  let items: Item[] = [
    ...seeds.map((s) => ({ memory: s.memory, hop: 0 })),
    ...expanded.map((m) => ({ memory: m, hop: tr.hopOf.get(m.id) ?? maxHops + 1 })),
  ];
  let truncated = false;
  const itemCost = (m: Memory) => estimateTokens(m.content) + ITEM_OVERHEAD_TOKENS;
  const edgesCost = (kept: Set<string>) =>
    tr.edges.filter((e) => kept.has(e.fromId) && kept.has(e.toId)).length * EDGE_OVERHEAD_TOKENS;
  let keptIds = new Set(items.map((it) => it.memory.id));
  while (
    items.length > 0 &&
    items.reduce((acc, it) => acc + itemCost(it.memory), 0) + edgesCost(keptIds) > budgetTokens
  ) {
    items.pop();
    keptIds = new Set(items.map((it) => it.memory.id));
    truncated = true;
  }

  const edges = tr.edges.filter((e) => keptIds.has(e.fromId) && keptIds.has(e.toId));
  const hopOf = new Map<string, number>();
  for (const it of items) hopOf.set(it.memory.id, it.hop);
  const tokenEstimate =
    items.reduce((acc, it) => acc + itemCost(it.memory), 0) + edgesCost(keptIds);

  return {
    seeds: seeds.filter((s) => keptIds.has(s.memory.id)),
    expanded: items.filter((it) => it.hop > 0).map((it) => it.memory),
    edges,
    hopOf,
    tokenEstimate,
    truncated,
  };
}

function renderMemoryLine(m: Memory, via: string): string {
  const meta = [
    m.kind,
    m.epistemic,
    m.lifecycle !== "active" ? m.lifecycle : null,
    m.project,
    via,
  ]
    .filter((v) => v != null && v !== "")
    .join(", ");
  const tags = m.tags.length > 0 ? ` tags:[${m.tags.join(", ")}]` : "";
  return `- [${m.id} | ${meta}]${tags} ${m.content}`;
}

/** Rendering deterministico del sottografo per iniezione nei prompt (Fase 3). */
export function renderSubgraph(sub: Subgraph, opts: { query?: string } = {}): string {
  const lines: string[] = [];
  const head = opts.query ? `## Sottografo per "${opts.query}"` : "## Sottografo";
  lines.push(`${head} (~${sub.tokenEstimate} token${sub.truncated ? ", troncato" : ""})`);
  if (sub.seeds.length === 0 && sub.expanded.length === 0 && sub.edges.length === 0) {
    lines.push("(nessuna memoria)");
    return lines.join("\n");
  }
  if (sub.seeds.length > 0) {
    lines.push(`### Seed (${sub.seeds.length})`);
    for (const s of sub.seeds) lines.push(renderMemoryLine(s.memory, `via:${s.via}`));
  }
  if (sub.expanded.length > 0) {
    lines.push(`### Espansione (${sub.expanded.length})`);
    for (const m of sub.expanded) {
      lines.push(renderMemoryLine(m, `hop ${sub.hopOf.get(m.id) ?? "?"}`));
    }
  }
  if (sub.edges.length > 0) {
    lines.push(`### Archi (${sub.edges.length})`);
    for (const e of sub.edges) {
      lines.push(`- ${e.fromId} -${e.relation}-> ${e.toId} [${e.status}]`);
    }
  }
  return lines.join("\n");
}