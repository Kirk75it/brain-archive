import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory, merge } from "../src/core/memories.ts";
import type { CreateMemoryInput } from "../src/core/memories.ts";
import { createEdge } from "../src/core/edges.ts";
import { addAlias } from "../src/core/aliases.ts";
import { buildMatch, renderSubgraph, searchSubgraph } from "../src/core/search.ts";
import type { Memory } from "../src/core/types.ts";
import { prov } from "./helpers.ts";

function mk(db: BrainDb, content: string, extra: Partial<Omit<CreateMemoryInput, "content" | "provenance">> = {}): Memory {
  return createMemory(db, { kind: "knowledge", content, provenance: prov(), ...extra });
}

test("seed FTS sul contenuto", () => {
  const db = openBrain();
  const a = mk(db, "il deploy usa una pipeline densa");
  mk(db, "contenuto non correlato");
  const sub = searchSubgraph(db, { query: "deploy pipeline" });
  assert.deepEqual(
    sub.seeds.map((s) => s.memory.id),
    [a.id],
  );
  assert.equal(sub.seeds[0]!.via, "content");
  assert.equal(sub.truncated, false);
});

test("diacritici: query senza accenti trova testo accentato", () => {
  const db = openBrain();
  const m = mk(db, "perché no, il soprannome è utile");
  const sub = searchSubgraph(db, { query: "perche soprannome" });
  assert.equal(sub.seeds.length, 1);
  assert.equal(sub.seeds[0]!.memory.id, m.id);
});

test("seed via alias", () => {
  const db = openBrain();
  const m = mk(db, "contenuto completamente neutro");
  addAlias(db, "Zeta-Function", m.id);
  const sub = searchSubgraph(db, { query: "zeta function" });
  assert.equal(sub.seeds.length, 1);
  assert.equal(sub.seeds[0]!.memory.id, m.id);
  assert.equal(sub.seeds[0]!.via, "alias");
});

test("match su contenuto e alias: seed unico via=both", () => {
  const db = openBrain();
  const m = mk(db, "alpha deploy pipeline");
  addAlias(db, "deploy core", m.id);
  const sub = searchSubgraph(db, { query: "deploy" });
  assert.equal(sub.seeds.length, 1);
  assert.equal(sub.seeds[0]!.via, "both");
});

test("boost project-first, mai esclusione (i tag sono filtri, non confini)", () => {
  const db = openBrain();
  const globalM = mk(db, "alpha beta gamma");
  const localM = mk(db, "alpha beta gamma", { project: "brain-archive" });
  const sub = searchSubgraph(db, { query: "alpha beta", project: "brain-archive" });
  assert.equal(sub.seeds.length, 2, "le memorie globali restano raggiungibili");
  assert.equal(sub.seeds[0]!.memory.id, localM.id, "il progetto corrente passa per primo");
  assert.ok(sub.seeds.some((s) => s.memory.id === globalM.id));
  const sub2 = searchSubgraph(db, { query: "alpha beta" });
  assert.equal(sub2.seeds.length, 2);
});

test("maxSeeds limita i seed", () => {
  const db = openBrain();
  for (let i = 0; i < 3; i++) mk(db, `alpha contenuto ${i}`);
  const sub = searchSubgraph(db, { query: "alpha", maxSeeds: 2 });
  assert.equal(sub.seeds.length, 2);
});

test("recupero lessicalmente distante attraverso le relazioni", () => {
  // Caso limite richiesto: il seed matcha per lessico, la memoria collegata
  // condivide zero token con la query ma è raggiungibile via arco.
  const db = openBrain();
  const a = mk(db, "deploy pipeline fallita per timeout", { project: "x" });
  const b = mk(db, "rollback strategico manuale", { project: "y" });
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  const sub = searchSubgraph(db, { query: "deploy" });
  assert.deepEqual(
    sub.seeds.map((s) => s.memory.id),
    [a.id],
  );
  assert.deepEqual(
    sub.expanded.map((m) => m.id),
    [b.id],
  );
  assert.equal(sub.edges.length, 1);
  assert.equal(sub.hopOf.get(b.id), 1);
  assert.ok(sub.tokenEstimate > 0);
});

test("maxHops configurabile: catena A-B-C", () => {
  const db = openBrain();
  const a = mk(db, "deploy pipeline");
  const b = mk(db, "rollback manuale");
  const c = mk(db, "bisect storico");
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  createEdge(db, { fromId: b.id, toId: c.id, relation: "caused", provenance: prov() });

  const s1 = searchSubgraph(db, { query: "deploy", maxHops: 1 });
  assert.deepEqual(
    s1.expanded.map((m) => m.id),
    [b.id],
  );

  const s2 = searchSubgraph(db, { query: "deploy", maxHops: 2 });
  assert.deepEqual(
    s2.expanded.map((m) => m.id),
    [b.id, c.id],
  );
  assert.equal(s2.hopOf.get(c.id), 2);
});

test("kinds filtra i seed; l'espansione non ri-filtra per kind", () => {
  const db = openBrain();
  const a = mk(db, "alpha deploy", { kind: "knowledge" });
  const b = mk(db, "beta deploy", { kind: "experience" });
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  const sub = searchSubgraph(db, { query: "deploy", kinds: ["knowledge"] });
  assert.deepEqual(
    sub.seeds.map((s) => s.memory.id),
    [a.id],
  );
  assert.deepEqual(
    sub.expanded.map((m) => m.id),
    [b.id],
    "b è experience ma resta raggiungibile via arco",
  );
});

test("memorie inactive escluse di default, incluse con includeInactive", () => {
  const db = openBrain();
  const a = mk(db, "alpha deploy pipeline");
  const b = mk(db, "beta deploy pipeline");
  merge(db, a.id, b.id, prov()); // b → merged
  const sub = searchSubgraph(db, { query: "deploy" });
  assert.deepEqual(
    sub.seeds.map((s) => s.memory.id),
    [a.id],
  );
  const sub2 = searchSubgraph(db, { query: "deploy", includeInactive: true });
  assert.equal(sub2.seeds.length, 2);
});

test("budget: drop di item interi, mai slice del contenuto", () => {
  const db = openBrain();
  const a = mk(db, `alpha ${"x".repeat(80)}`); // cost = ceil(86/4)+24 = 46
  const b = mk(db, `alpha ${"y".repeat(80)}`); // cost = 46
  const sub = searchSubgraph(db, { query: "alpha", budgetTokens: 50 });
  assert.equal(sub.truncated, true);
  assert.equal(sub.seeds.length, 1);
  assert.equal(sub.seeds[0]!.memory.id, a.id, "scelto il meglio classificato");
  assert.equal(sub.seeds[0]!.memory.content, a.content, "contenuto intatto, non sliceato");
  assert.equal(sub.tokenEstimate, 46);
});

test("budget generoso: niente troncatura", () => {
  const db = openBrain();
  mk(db, "alpha deploy");
  const sub = searchSubgraph(db, { query: "alpha", budgetTokens: 10000 });
  assert.equal(sub.truncated, false);
});

test("query vuota o solo punteggiatura → sottografo vuoto", () => {
  const db = openBrain();
  mk(db, "contenuto");
  for (const q of ["", "   ", "!!! ???", "..."]) {
    const sub = searchSubgraph(db, { query: q });
    assert.equal(sub.seeds.length, 0);
    assert.equal(sub.truncated, false);
    assert.equal(sub.tokenEstimate, 0);
  }
});

test("syntax FTS5 nell'input utente è sanitizzata, non crasha", () => {
  const db = openBrain();
  const a = mk(db, "deploy rapido");
  assert.doesNotThrow(() => searchSubgraph(db, { query: 'deploy" OR "NEAR(a b)' }));
  assert.doesNotThrow(() => searchSubgraph(db, { query: "deploy AND NOT pipeline" }));
  assert.doesNotThrow(() => searchSubgraph(db, { query: '"deploy' }));
  const sub = searchSubgraph(db, { query: "deploy AND NOT pipeline" });
  assert.ok(sub.seeds.some((s) => s.memory.id === a.id));
});

test("buildMatch: folding accenti + OR-join di token alfanumerici", () => {
  assert.equal(buildMatch("perché no!"), '"perche" OR "no"');
  assert.equal(buildMatch("a-b_c"), '"a" OR "b" OR "c"');
  assert.equal(buildMatch("!!!"), "");
  assert.equal(buildMatch(""), "");
});

test("renderSubgraph: id, archi, stato, troncamento", () => {
  const db = openBrain();
  const a = mk(db, "deploy pipeline", { tags: ["ops"] });
  const b = mk(db, "rollback manuale");
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  const sub = searchSubgraph(db, { query: "deploy" });
  const text = renderSubgraph(sub, { query: "deploy" });
  assert.ok(text.includes("Sottografo"));
  assert.ok(text.includes(a.id));
  assert.ok(text.includes(b.id));
  assert.ok(text.includes(`-${"relates"}->`.replace("-", "-")), "formato arco");
  assert.ok(text.includes("[proposed]"));
  assert.ok(text.includes("tags:[ops]"));
  assert.ok(!text.includes("troncato"));

  const tight = searchSubgraph(db, { query: "deploy", budgetTokens: 10 });
  const tightText = renderSubgraph(tight);
  assert.ok(tightText.includes("troncato"));

  const empty = renderSubgraph(searchSubgraph(db, { query: "zzz-invisibile" }));
  assert.ok(empty.includes("nessuna memoria"));
});

test("retrieval many-a-molti: un alias condiviso restituisce tutte le memorie", () => {
  // Revisione dell'operatore: "Qwen4" può identificare numerose conoscenze
  // differenti — il retrieval non deve perderne nessuna.
  const db = openBrain();
  const a = mk(db, "esperienza con il deploy del kernel");
  const b = mk(db, "conoscenza dell'architettura interna");
  const c = mk(db, "outcome di un test automatico");
  addAlias(db, "Qwen4", a.id);
  addAlias(db, "Qwen4", b.id);
  addAlias(db, "Qwen4", c.id);
  const sub = searchSubgraph(db, { query: "Qwen4" });
  assert.equal(sub.seeds.length, 3, "tutte le memorie associate all'alias");
  assert.ok(sub.seeds.every((s) => s.via === "alias"));
  assert.deepEqual(
    new Set(sub.seeds.map((s) => s.memory.id)),
    new Set([a.id, b.id, c.id]),
  );
});

test("maxSeeds e budget gestiscono risultati numerosi da alias condivisi", () => {
  const db = openBrain();
  for (let i = 0; i < 12; i++) {
    const m = mk(db, `memory number ${i} about deploy`);
    addAlias(db, "DeployCore", m.id);
  }
  const capped = searchSubgraph(db, { query: "DeployCore", maxSeeds: 5 });
  assert.equal(capped.seeds.length, 5, "il tetto sui seed si applica anche ai match multipli");

  const tight = searchSubgraph(db, { query: "DeployCore", budgetTokens: 100 });
  assert.equal(tight.truncated, true);
  assert.ok(tight.seeds.length < 12, "il budget scarta item interi");
  assert.ok(tight.seeds.length > 0);
  for (const s of tight.seeds) {
    assert.equal(s.memory.content.length > 10, true, "contenuto mai sliceato");
  }

  const generous = searchSubgraph(db, {
    query: "DeployCore",
    maxSeeds: 12,
    budgetTokens: 100000,
  });
  assert.equal(generous.seeds.length, 12, "budget e tetto ampi: nessuna perdita");
  assert.equal(generous.truncated, false);
});