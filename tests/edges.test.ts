import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import { createEdge, getEdge, listEdges, setEdgeStatus } from "../src/core/edges.ts";
import type { Memory } from "../src/core/types.ts";
import { prov } from "./helpers.ts";

function mk(db: BrainDb, content: string): Memory {
  return createMemory(db, { kind: "knowledge", content, provenance: prov() });
}

test("createEdge: etichetta libera, default proposed, provenienza", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  const p = prov();
  const e = createEdge(db, { fromId: a.id, toId: b.id, relation: "ha-lavorato-con", provenance: p });
  assert.equal(e.status, "proposed");
  assert.equal(e.relation, "ha-lavorato-con");
  assert.deepEqual(e.provenance, p);
  assert.equal(e.fromId, a.id);
  assert.equal(e.toId, b.id);
});

test("createEdge: idempotente su terna proposta/supportata", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  const e1 = createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  const e2 = createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  assert.equal(e1.id, e2.id);
  setEdgeStatus(db, e1.id, "supported");
  const e3 = createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  assert.equal(e3.id, e1.id);
  assert.equal(e3.status, "supported", "ri-proposal non degrada uno stato più forte");
});

test("createEdge: ri-proposta rianima rejected/retracted con nuova provenienza", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  const e = createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  setEdgeStatus(db, e.id, "rejected");
  const p2 = prov({ sessionId: "sess-nuova" });
  const revived = createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: p2 });
  assert.equal(revived.id, e.id, "stessa riga: l'id dell'arco non viene riutilizzato per un arco nuovo");
  assert.equal(revived.status, "proposed");
  assert.equal(revived.provenance.sessionId, "sess-nuova");
});

test("createEdge: self-loop e relation vuota → errore", () => {
  const db = openBrain();
  const a = mk(db, "a");
  assert.throws(
    () => createEdge(db, { fromId: a.id, toId: a.id, relation: "relates", provenance: prov() }),
    /se stesso/,
  );
  const b = mk(db, "b");
  assert.throws(
    () => createEdge(db, { fromId: a.id, toId: b.id, relation: "  ", provenance: prov() }),
    /relation vuota/,
  );
});

test("createEdge:FK sugli estremi", () => {
  const db = openBrain();
  assert.throws(
    () => createEdge(db, { fromId: "mX", toId: "mY", relation: "relates", provenance: prov() }),
    /FOREIGN KEY/i,
  );
});

test("setEdgeStatus: transizioni e provenienza opzionale", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  const e = createEdge(db, { fromId: a.id, toId: b.id, relation: "caused", provenance: prov() });
  const e2 = setEdgeStatus(db, e.id, "supported");
  assert.equal(e2.status, "supported");
  const p = prov({ sessionId: "sess-x" });
  const e3 = setEdgeStatus(db, e.id, "retracted", p);
  assert.equal(e3.status, "retracted");
  assert.equal(e3.provenance.sessionId, "sess-x");
  assert.throws(() => setEdgeStatus(db, "eX", "proposed"), /inesistente/);
});

test("listEdges: direzioni e filtro status", () => {
  const db = openBrain();
  const a = mk(db, "a");
  const b = mk(db, "b");
  const c = mk(db, "c");
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  const e2 = createEdge(db, { fromId: b.id, toId: c.id, relation: "caused", provenance: prov() });
  createEdge(db, { fromId: a.id, toId: c.id, relation: "contradicts", provenance: prov() });
  setEdgeStatus(db, e2.id, "supported");

  const allA = listEdges(db, a.id);
  assert.equal(allA.length, 2, "a ha due archi (out)");
  const outA = listEdges(db, a.id, { direction: "out" });
  assert.equal(outA.length, 2);
  const inA = listEdges(db, a.id, { direction: "in" });
  assert.equal(inA.length, 0);
  const allB = listEdges(db, b.id);
  assert.equal(allB.length, 2, "b: un in + un out");
  const supportedOnly = listEdges(db, b.id, { statuses: ["supported"] });
  assert.equal(supportedOnly.length, 1);
  assert.equal(supportedOnly[0]!.relation, "caused");
  assert.equal(getEdge(db, "eX"), null);
});

test("relazioni tra progetti diversi: gli archi attraversano i confini dei tag", () => {
  const db = openBrain();
  const a = createMemory(db, {
    kind: "knowledge",
    content: "conoscenza progetto X",
    project: "x",
    provenance: prov(),
  });
  const b = createMemory(db, {
    kind: "experience",
    content: "esperienza progetto Y",
    project: "y",
    provenance: prov(),
  });
  const e = createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  assert.equal(getEdge(db, e.id)!.status, "proposed");
  assert.deepEqual(
    listEdges(db, a.id).map((x) => x.id),
    [e.id],
  );
});