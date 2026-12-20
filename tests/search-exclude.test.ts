import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain, createMemory, createEdge, searchSubgraph } from "../src/core/index.ts";
import { prov } from "./helpers.ts";

test("excludeIds: filtra seed ed espansione (anti-duplicazione per l'iniezione)", () => {
  const db = openBrain();
  const a = createMemory(db, {
    kind: "knowledge",
    content: "La cache KV di Loom abilita il prompt caching su Strix Halo",
    provenance: prov(),
  });
  // Dominio diverso, raggiungibile solo via grafo (le parole non combaciano).
  const b = createMemory(db, {
    kind: "knowledge",
    content: "Gli aromi grassosi si conservano meglio sott'olio in dispensa",
    provenance: prov(),
  });
  createEdge(db, { fromId: a.id, toId: b.id, relation: "analogia-di", provenance: prov() });

  const all = searchSubgraph(db, { query: "cache KV Loom", maxHops: 1 });
  const idsAll = [...all.seeds.map((s) => s.memory.id), ...all.expanded.map((m) => m.id)];
  assert.ok(idsAll.includes(a.id), "seed presente senza exclusioni");
  assert.ok(idsAll.includes(b.id), "espansione via grafo presente senza exclusioni");

  const sub = searchSubgraph(db, { query: "cache KV Loom", maxHops: 1, excludeIds: [a.id] });
  const ids = [...sub.seeds.map((s) => s.memory.id), ...sub.expanded.map((m) => m.id)];
  assert.ok(!ids.includes(a.id), "il seed escluso non compare");
  assert.ok(!ids.includes(b.id), "senza il seed escluso l'espansione non raggiunge il vicino");
  assert.equal(sub.edges.length, 0, "gli archi verso id esclusi non vengono renderizzati");
});

test("excludeIds vuoto o assente → nessun filtraggio", () => {
  const db = openBrain();
  const a = createMemory(db, { kind: "knowledge", content: "alpha beta gamma", provenance: prov() });
  const base = searchSubgraph(db, { query: "alpha beta" });
  const withEmpty = searchSubgraph(db, { query: "alpha beta", excludeIds: [] });
  assert.equal(base.seeds.length, withEmpty.seeds.length);
  assert.ok(base.seeds.some((s) => s.memory.id === a.id));
});