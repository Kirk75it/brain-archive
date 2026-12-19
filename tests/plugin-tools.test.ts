import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import { createEdge, listEdges } from "../src/core/edges.ts";
import { createBrainTools } from "../src/plugin/tools.ts";
import { prov } from "./helpers.ts";

function makeDb() {
  const db = openBrain();
  const m1 = createMemory(db, {
    kind: "knowledge",
    content: "Loom decodifica Qwen4-35B a 52 tok/s su Strix Halo",
    provenance: prov(),
  });
  const m2 = createMemory(db, {
    kind: "knowledge",
    content: "Strix Halo è la piattaforma di riferimento",
    provenance: prov(),
  });
  const tools = createBrainTools({ db, project: null, budgetTokens: 2000 });
  const byName = new Map(tools.map((t) => [t.name, t]));
  return { db, m1, m2, tools, byName };
}

const CTX = { sessionID: "sess-tool" };

test("i tre tool esistono con nomi, descrizioni e required attesi", () => {
  const { tools, byName } = makeDb();
  assert.deepEqual(tools.map((t) => t.name), ["brain_search", "brain_get", "brain_link"]);
  for (const t of tools) assert.ok(t.description.length > 0);
  assert.deepEqual(byName.get("brain_search")!.input["required"], ["query"]);
  assert.deepEqual(byName.get("brain_get")!.input["required"], ["id"]);
  assert.deepEqual(byName.get("brain_link")!.input["required"], ["fromId", "toId", "relation"]);
});

test("brain_search: hit → sottografo renderizzato con id e contenuto", async () => {
  const { m1, byName } = makeDb();
  const res = await byName.get("brain_search")!.execute({ query: "Loom decodifica" }, CTX);
  assert.match(res.content, /## Sottografo/);
  assert.ok(res.content.includes(m1.id));
  assert.ok(res.content.includes("52 tok/s"));
});

test("brain_search: nessuna hit → messaggio esplicito", async () => {
  const { byName } = makeDb();
  const res = await byName.get("brain_search")!.execute({ query: "zzzquantumxyz" }, CTX);
  assert.equal(res.content, 'Nessuna memoria associata a "zzzquantumxyz".');
});

test("brain_search: input non fidato → errori come testo, mai throw", async () => {
  const { byName } = makeDb();
  const search = byName.get("brain_search")!;
  assert.match((await search.execute("str", CTX)).content, /atteso un oggetto input/);
  assert.match((await search.execute({}, CTX)).content, /`query` è obbligatoria e non vuota/);
  assert.match(
    (await search.execute({ query: "x", maxSeeds: 0 }, CTX)).content,
    /`maxSeeds` deve essere un intero >= 1/,
  );
  assert.match(
    (await search.execute({ query: "x", maxHops: -1 }, CTX)).content,
    /`maxHops` deve essere un intero >= 0/,
  );
  assert.match(
    (await search.execute({ query: "x", budgetTokens: "tanti" }, CTX)).content,
    /`budgetTokens` deve essere un intero >= 1/,
  );
});

test("brain_search: project di deps è il default, boost non esclusione", async () => {
  const db = openBrain();
  const m1 = createMemory(db, {
    kind: "knowledge",
    content: "Loom decodifica Qwen4-35B",
    provenance: prov(),
  });
  const tools = createBrainTools({ db, project: "proj-x", budgetTokens: 2000 });
  const search = tools.find((t) => t.name === "brain_search")!;
  const res = await search.execute({ query: "Loom decodifica" }, CTX);
  assert.ok(res.content.includes(m1.id), "memoria senza project resta raggiungibile");
});

test("brain_get: memoria completa con provenienza e stati", async () => {
  const { m1, byName } = makeDb();
  const res = await byName.get("brain_get")!.execute({ id: m1.id }, CTX);
  assert.ok(res.content.includes(`# ${m1.id}`));
  assert.match(res.content, /kind: knowledge \| epistemic: observed \| lifecycle: active/);
  assert.ok(res.content.includes("Loom decodifica"));
  assert.match(res.content, /provenance: session sess-\d+ \| host \| mode manual \| \d{4}-/);
});

test("brain_get: id sconosciuto o mancante → testo esplicito", async () => {
  const { byName } = makeDb();
  const get = byName.get("brain_get")!;
  assert.match((await get.execute({ id: "m999" }, CTX)).content, /Nessuna memoria con id "m999"/);
  assert.match((await get.execute({}, CTX)).content, /`id` è obbligatorio e non vuoto/);
});

test("brain_get: elenca gli archi della memoria", async () => {
  const { db, m1, m2, byName } = makeDb();
  createEdge(db, { fromId: m1.id, toId: m2.id, relation: "relates", provenance: prov() });
  const res = await byName.get("brain_get")!.execute({ id: m1.id }, CTX);
  assert.match(res.content, /archi \(1\):/);
  assert.ok(res.content.includes(`- ${m1.id} -relates-> ${m2.id} [proposed]`));
});

test("brain_link: proposta manual/proposed con provenienza dal context", async () => {
  const { db, m1, m2, byName } = makeDb();
  const res = await byName
    .get("brain_link")!
    .execute({ fromId: m1.id, toId: m2.id, relation: "example-of" }, { sessionID: "sess-link" });
  assert.match(res.content, new RegExp(`Arco \\w+: ${m1.id} -example-of-> ${m2.id} \\[proposed\\]`));
  const edges = listEdges(db, m1.id);
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.status, "proposed");
  assert.equal(edges[0]!.provenance.mode, "manual");
  assert.equal(edges[0]!.provenance.provider, "opencode-plugin");
  assert.equal(edges[0]!.provenance.sessionId, "sess-link");
});

test("brain_link: self-link, id inesistenti e campi mancanti → errori espliciti", async () => {
  const { m1, m2, byName } = makeDb();
  const link = byName.get("brain_link")!;
  assert.match(
    (await link.execute({ fromId: m1.id, toId: m1.id, relation: "x" }, CTX)).content,
    /sé stesso/,
  );
  assert.match(
    (await link.execute({ fromId: "m999", toId: m2.id, relation: "x" }, CTX)).content,
    /memoria inesistente: m999/,
  );
  assert.match(
    (await link.execute({ fromId: m1.id, toId: m2.id }, CTX)).content,
    /`fromId`, `toId` e `relation` sono obbligatori/,
  );
  assert.match((await link.execute("str", CTX)).content, /atteso un oggetto input/);
});