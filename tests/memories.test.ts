import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import {
  createMemory,
  getMemory,
  listMemories,
  merge,
  restore,
  setEpistemic,
  supersede,
  updateMemory,
} from "../src/core/memories.ts";
import type { CreateMemoryInput } from "../src/core/memories.ts";
import { getEdge } from "../src/core/edges.ts";
import type { Memory } from "../src/core/types.ts";
import { prov } from "./helpers.ts";

function mk(db: BrainDb, content: string, extra: Partial<Omit<CreateMemoryInput, "content" | "provenance">> = {}): Memory {
  return createMemory(db, { kind: "knowledge", content, provenance: prov(), ...extra });
}

test("createMemory: default epistemic=observed, lifecycle=active, tags=[]", () => {
  const db = openBrain();
  const m = mk(db, "fatto X e ottenuto Y");
  assert.equal(m.epistemic, "observed");
  assert.equal(m.lifecycle, "active");
  assert.deepEqual(m.tags, []);
  assert.equal(m.project, null);
  assert.equal(m.kind, "knowledge");
  assert.ok(m.createdAt > 0);
  const again = getMemory(db, m.id);
  assert.deepEqual(again, m);
});

test("createMemory: provenienza round-trip", () => {
  const db = openBrain();
  const p = prov({ runId: "r7" });
  const m = createMemory(db, { kind: "experience", content: "x", provenance: p });
  assert.deepEqual(m.provenance, p);
});

test("createMemory: content vuoto → errore", () => {
  const db = openBrain();
  assert.throws(
    () => createMemory(db, { kind: "knowledge", content: "   ", provenance: prov() }),
    /content vuoto/,
  );
});

test("updateMemory: content/tags/progetto e refreshed updated_at", () => {
  const db = openBrain();
  const m = mk(db, "testo vecchio");
  const m2 = updateMemory(db, m.id, {
    content: "testo nuovo",
    tags: ["a", "b"],
    project: "brain-archive",
  });
  assert.equal(m2.content, "testo nuovo");
  assert.deepEqual(m2.tags, ["a", "b"]);
  assert.equal(m2.project, "brain-archive");
  assert.ok(m2.updatedAt >= m.updatedAt);
  // il contenuto aggiornato fluisce nel seed FTS
  const hits = db
    .prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'nuovo'`)
    .all();
  assert.equal(hits.length, 1);
});

test("updateMemory: id inesistente → errore; patch vuota → no-op", () => {
  const db = openBrain();
  assert.throws(() => updateMemory(db, "mX", { content: "x" }), /inesistente/);
  const m = mk(db, "stabile");
  const m2 = updateMemory(db, m.id, {});
  assert.deepEqual(m2, m);
});

test("setEpistemic non tocca il lifecycle (assi ortogonali)", () => {
  const db = openBrain();
  const m = mk(db, "x");
  const m2 = setEpistemic(db, m.id, "hypothesis");
  assert.equal(m2.epistemic, "hypothesis");
  assert.equal(m2.lifecycle, "active");
});

test("listMemories: filtri kind/epistemic/lifecycle/project/tag/active", () => {
  const db = openBrain();
  mk(db, "alpha", { kind: "experience", project: "p1", tags: ["tools"] });
  mk(db, "beta", { kind: "knowledge", project: "p2", epistemic: "verified", tags: ["graph"] });
  const a = mk(db, "gamma", { project: "p1" });
  const b = mk(db, "delta", { project: "p1" });
  supersede(db, a.id, b.id, prov());

  assert.equal(listMemories(db, { kind: "experience" }).length, 1);
  assert.equal(listMemories(db, { epistemic: "verified" })[0]!.content, "beta");
  assert.equal(listMemories(db, { lifecycle: "superseded" })[0]!.content, "gamma");
  assert.equal(listMemories(db, { project: "p2" }).length, 1);
  assert.equal(listMemories(db, { tag: "tools" })[0]!.content, "alpha");
  assert.equal(
    listMemories(db, { active: true }).every((m) => m.lifecycle === "active"),
    true,
  );
  assert.equal(listMemories(db, { active: true }).length, 3); // alpha superseded esclusa
  // ordinamento: più recenti per prime
  const all = listMemories(db);
  assert.equal(all.length, 4);
  for (let i = 1; i < all.length; i++) {
    assert.ok(all[i - 1]!.createdAt >= all[i]!.createdAt);
  }
  assert.equal(listMemories(db, { limit: 2 }).length, 2);
});

test("supersede: lifecycle, arco supported, contenuto intatto (mai delete fisico)", () => {
  const db = openBrain();
  const oldM = mk(db, "vecchia teoria");
  const newM = mk(db, "teoria corretta");
  const res = supersede(db, oldM.id, newM.id, prov());
  assert.equal(res.edge.relation, "supersedes");
  assert.equal(res.edge.status, "supported");
  assert.equal(res.edge.fromId, newM.id);
  assert.equal(res.edge.toId, oldM.id);
  assert.equal(getMemory(db, oldM.id)!.lifecycle, "superseded");
  assert.equal(getMemory(db, oldM.id)!.content, "vecchia teoria");
  assert.equal(getMemory(db, newM.id)!.lifecycle, "active");
});

test("supersede: guardie (inesistente, self, non-active)", () => {
  const db = openBrain();
  assert.throws(() => supersede(db, "mX", "mY", prov()), /inesistente/);
  const a = mk(db, "a");
  const b = mk(db, "b");
  const c = mk(db, "c");
  assert.throws(() => supersede(db, a.id, a.id, prov()), /se stessa/);
  supersede(db, a.id, b.id, prov());
  assert.throws(() => supersede(db, a.id, c.id, prov()), /non è active/);
});

test("merge: assorbita → merged, arco merged-into, survivor intatto", () => {
  const db = openBrain();
  const survivor = mk(db, "conoscenza consolidata");
  const absorbed = mk(db, "variante della stessa conoscenza");
  const res = merge(db, survivor.id, absorbed.id, prov());
  assert.equal(res.edge.relation, "merged-into");
  assert.equal(res.edge.status, "supported");
  assert.equal(res.edge.fromId, absorbed.id);
  assert.equal(res.edge.toId, survivor.id);
  assert.equal(getMemory(db, absorbed.id)!.lifecycle, "merged");
  assert.equal(getMemory(db, absorbed.id)!.content, "variante della stessa conoscenza");
  assert.equal(getMemory(db, survivor.id)!.lifecycle, "active");
});

test("merge: guardie (self, survivor/assorbita non active)", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  const c = mk(db, "c");
  assert.throws(() => merge(db, a.id, a.id, prov()), /se stessa/);
  merge(db, a.id, b.id, prov());
  assert.throws(() => merge(db, a.id, b.id, prov()), /non è active/);
  assert.throws(() => merge(db, b.id, c.id, prov()), /non è active/); // survivor merged? no: b è merged
});

test("restore: inverte un merge (reversibilità del fold)", () => {
  const db = openBrain();
  const survivor = mk(db, "s");
  const absorbed = mk(db, "a");
  const res = merge(db, survivor.id, absorbed.id, prov());
  const r = restore(db, absorbed.id);
  assert.equal(r.memory.lifecycle, "active");
  assert.deepEqual(r.retractedEdgeIds, [res.edge.id]);
  assert.equal(getEdge(db, res.edge.id)!.status, "retracted");
  assert.equal(getMemory(db, survivor.id)!.lifecycle, "active"); // survivor invariato
  assert.equal(getMemory(db, absorbed.id)!.content, "a");
});

test("restore: inverte un supersede", () => {
  const db = openBrain();
  const oldM = mk(db, "vecchia");
  const newM = mk(db, "nuova");
  const res = supersede(db, oldM.id, newM.id, prov());
  const r = restore(db, oldM.id);
  assert.equal(r.memory.lifecycle, "active");
  assert.deepEqual(r.retractedEdgeIds, [res.edge.id]);
  assert.equal(getEdge(db, res.edge.id)!.status, "retracted");
  assert.equal(getMemory(db, newM.id)!.lifecycle, "active");
});

test("restore su memoria già active: no-op", () => {
  const db = openBrain();
  const m = mk(db, "x");
  const r = restore(db, m.id);
  assert.equal(r.memory.lifecycle, "active");
  assert.deepEqual(r.retractedEdgeIds, []);
});

test("restore: id inesistente → errore", () => {
  const db = openBrain();
  assert.throws(() => restore(db, "mX"), /inesistente/);
});

test("gli id non vengono mai riutilizzati attraverso fold e restore", () => {
  const db = openBrain();
  const seen: string[] = [];
  const a = mk(db, "a");
  const b = mk(db, "b");
  const c = mk(db, "c");
  seen.push(a.id, b.id, c.id);
  merge(db, a.id, b.id, prov());
  restore(db, b.id);
  supersede(db, c.id, a.id, prov());
  const d = mk(db, "d");
  seen.push(d.id);
  assert.equal(new Set(seen).size, 4, "id tutti distinti");
  const nums = seen.map((id) => Number(id.slice(1)));
  assert.deepEqual(nums, [...nums].sort((x, y) => x - y), "contatore monotono");
  assert.equal(d.id, "m4");
});