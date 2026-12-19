import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory, merge, supersede } from "../src/core/memories.ts";
import type { CreateMemoryInput } from "../src/core/memories.ts";
import { createEdge, setEdgeStatus } from "../src/core/edges.ts";
import { traverse } from "../src/core/graph.ts";
import type { Memory } from "../src/core/types.ts";
import { prov } from "./helpers.ts";

function mk(db: BrainDb, content: string, extra: Partial<Omit<CreateMemoryInput, "content" | "provenance">> = {}): Memory {
  return createMemory(db, { kind: "knowledge", content, provenance: prov(), ...extra });
}

function ids(memories: Memory[]): string[] {
  return memories.map((m) => m.id);
}

/** Catena a -relates-> b -relates-> c (tutti proposed). */
function chain(db: BrainDb) {
  const a = mk(db, "alpha contenuto");
  const b = mk(db, "beta contenuto");
  const c = mk(db, "gamma contenuto");
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  createEdge(db, { fromId: b.id, toId: c.id, relation: "relates", provenance: prov() });
  return { a, b, c };
}

test("BFS: profondità configurabile (0, 1, 2)", () => {
  const db = openBrain();
  const { a, b, c } = chain(db);
  const t0 = traverse(db, [a.id], { maxHops: 0 });
  assert.deepEqual(ids(t0.memories), [a.id]);
  assert.equal(t0.edges.length, 0);

  const t1 = traverse(db, [a.id], { maxHops: 1 });
  assert.deepEqual(ids(t1.memories), [a.id, b.id]);
  assert.equal(t1.hopOf.get(b.id), 1);
  assert.equal(t1.maxHopsReached, 1);

  const t2 = traverse(db, [a.id], { maxHops: 2 });
  assert.deepEqual(ids(t2.memories), [a.id, b.id, c.id]);
  assert.equal(t2.hopOf.get(c.id), 2);
  assert.equal(t2.maxHopsReached, 2);
  assert.equal(t2.edges.length, 2, "entrambi gli archi della catena");
});

test("BFS: default maxHops=2", () => {
  const db = openBrain();
  const { a, c } = chain(db);
  const t = traverse(db, [a.id]);
  assert.ok(ids(t.memories).includes(c.id));
});

test("BFS: cicli non bloccano", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  createEdge(db, { fromId: b.id, toId: a.id, relation: "caused", provenance: prov() });
  const t = traverse(db, [a.id], { maxHops: 5 });
  assert.equal(t.memories.length, 2);
  assert.equal(t.hopOf.get(b.id), 1);
});

test("BFS: rejected e retracted non si attraversano", () => {
  const db = openBrain();
  const { a, b, c } = chain(db);
  const edges = db
    .prepare(`SELECT id, relation FROM edges WHERE from_id = ?`)
    .all(b.id) as { id: string; relation: string }[];
  const bToC = edges.find((e) => e.relation === "relates")!;
  setEdgeStatus(db, bToC.id, "rejected");
  const t = traverse(db, [a.id], { maxHops: 2 });
  assert.deepEqual(ids(t.memories), [a.id, b.id], "c non raggiunto: arco rejected");

  setEdgeStatus(db, bToC.id, "retracted");
  const t2 = traverse(db, [a.id], { maxHops: 2 });
  assert.deepEqual(ids(t2.memories), [a.id, b.id], "c non raggiunto: arco retracted");
});

test("BFS: statuses custom può includere rejected", () => {
  const db = openBrain();
  const { a, b, c } = chain(db);
  const bToC = db
    .prepare(`SELECT id FROM edges WHERE from_id = ? AND relation = 'relates'`)
    .get(b.id) as { id: string };
  setEdgeStatus(db, bToC.id, "rejected");
  const t = traverse(db, [a.id], {
    maxHops: 2,
    statuses: ["proposed", "supported", "rejected"],
  });
  assert.ok(ids(t.memories).includes(c.id));
});

test("BFS: lineage saltata di default, attraversabile con skipLineage=false", () => {
  const db = openBrain();
  const oldM = mk(db, "vecchia teoria");
  const newM = mk(db, "teoria corretta");
  supersede(db, oldM.id, newM.id, prov());

  const tDefault = traverse(db, [newM.id], { maxHops: 2 });
  assert.deepEqual(ids(tDefault.memories), [newM.id], "lifecycle: supersedes non è associazione");

  const tLineage = traverse(db, [newM.id], { maxHops: 2, skipLineage: false });
  assert.deepEqual(
    ids(tLineage.memories),
    [newM.id],
    "old è superseded (inactive): nemmeno con skipLineage=false entra senza includeInactive",
  );

  const tBoth = traverse(db, [newM.id], {
    maxHops: 2,
    skipLineage: false,
    includeInactive: true,
  });
  assert.deepEqual(ids(tBoth.memories), [newM.id, oldM.id]);
});

test("BFS: memoria inactive non si espande di default", () => {
  const db = openBrain();
  const { a, b, c } = chain(db);
  merge(db, a.id, b.id, prov()); // b → merged

  const tDefault = traverse(db, [a.id], { maxHops: 2 });
  assert.deepEqual(ids(tDefault.memories), [a.id], "b inactive: non raggiunta, c irraggiungibile");

  const tInactive = traverse(db, [a.id], { maxHops: 2, includeInactive: true });
  assert.deepEqual(ids(tInactive.memories), [a.id, b.id, c.id]);
});

test("BFS: direzioni out/in/both", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });

  const fromB = traverse(db, [b.id], { direction: "out" });
  assert.deepEqual(ids(fromB.memories), [b.id], "da b: nessun arco uscente");
  const intoB = traverse(db, [b.id], { direction: "in" });
  assert.deepEqual(ids(intoB.memories), [b.id, a.id], "da b: arco entrante porta a a");
  const both = traverse(db, [b.id], { direction: "both" });
  assert.equal(both.memories.length, 2);
});

test("BFS: relazioni tra progetti diversi (nessun confine nei tag)", () => {
  const db = openBrain();
  const a = mk(db, "conoscenza locale", { project: "x" });
  const b = mk(db, "conoscenza globale", { project: undefined });
  createEdge(db, { fromId: a.id, toId: b.id, relation: "example-of", provenance: prov() });
  const t = traverse(db, [a.id]);
  assert.deepEqual(ids(t.memories), [a.id, b.id]);
});

test("BFS: start inesistente ignorato, lista vuota → risultato vuoto", () => {
  const db = openBrain();
  const t = traverse(db, ["mX"]);
  assert.deepEqual(t.memories, []);
  assert.deepEqual(t.edges, []);
  assert.equal(t.maxHopsReached, 0);
  const t2 = traverse(db, []);
  assert.deepEqual(t2.memories, []);
});

test("BFS: archi restituiti solo con entrambi gli estremi nel risultato", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  const c = mk(db, "c");
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  createEdge(db, { fromId: b.id, toId: c.id, relation: "relates", provenance: prov() });
  // maxHops=1: c fuori → l'arco b→c non deve comparire
  const t = traverse(db, [a.id], { maxHops: 1 });
  assert.equal(t.edges.length, 1);
  assert.equal(t.edges[0]!.relation, "relates");
  assert.ok(t.edges[0]!.toId === b.id);
});