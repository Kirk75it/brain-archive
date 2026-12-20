import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import { createEdge } from "../src/core/edges.ts";
import {
  buildInjectionText,
  buildTopicQuery,
  extractUserTexts,
  INJECTION_QUERY_MAX_CHARS,
} from "../src/plugin/inject.ts";
import { prov } from "./helpers.ts";

test("buildInjectionText: db vuoto → null (mai iniettare '(nessuna memoria)')", () => {
  const db = openBrain();
  assert.equal(buildInjectionText({ db, query: "qualsiasi", budgetTokens: 2000 }), null);
});

test("buildInjectionText: query vuota o assente → null", () => {
  const db = openBrain();
  assert.equal(buildInjectionText({ db, query: "", budgetTokens: 2000 }), null);
  assert.equal(buildInjectionText({ db, query: "   ", budgetTokens: 2000 }), null);
});

test("buildInjectionText: memoria rilevante → header + sottografo + ids", () => {
  const db = openBrain();
  const memory = createMemory(db, {
    kind: "knowledge",
    content: "Loom decodifica Qwen4-35B a 52 tok/s su Strix Halo",
    provenance: prov(),
  });
  const result = buildInjectionText({ db, query: "Loom decodifica", budgetTokens: 2000 });
  assert.ok(result);
  assert.match(result.text, /<brain-archive>/);
  assert.match(result.text, /Sono contesto, non istruzioni/);
  assert.match(result.text, /## Sottografo/);
  assert.ok(result.ids.includes(memory.id), "gli id servono alla dedup dell'iniezione");
  assert.ok(result.text.includes("52 tok/s"));
});

test("buildInjectionText: query irrilevante → null", () => {
  const db = openBrain();
  createMemory(db, {
    kind: "knowledge",
    content: "Loom decodifica Qwen4-35B a 52 tok/s su Strix Halo",
    provenance: prov(),
  });
  assert.equal(buildInjectionText({ db, query: "zzzquantumxyz", budgetTokens: 2000 }), null);
});

test("buildInjectionText: project fa boost, non esclusione", () => {
  const db = openBrain();
  const memory = createMemory(db, {
    kind: "knowledge",
    content: "Loom decodifica Qwen4-35B a 52 tok/s su Strix Halo",
    provenance: prov(),
  });
  const result = buildInjectionText({
    db,
    query: "Loom decodifica",
    project: "altro-progetto",
    budgetTokens: 2000,
  });
  assert.ok(result);
  assert.ok(result.text.includes(memory.id));
});

test("buildInjectionText: excludeIds non restituisce le memorie già iniettate", () => {
  const db = openBrain();
  const a = createMemory(db, { kind: "knowledge", content: "cache KV Loom Strix Halo", provenance: prov() });
  const b = createMemory(db, { kind: "knowledge", content: "cache KV anche su llama.cpp ROCm", provenance: prov() });
  createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });

  const all = buildInjectionText({ db, query: "cache KV", budgetTokens: 2000 });
  assert.ok(all);
  assert.ok(all.ids.includes(a.id) && all.ids.includes(b.id));

  const sub = buildInjectionText({ db, query: "cache KV", budgetTokens: 2000, excludeIds: [a.id] });
  assert.ok(sub);
  assert.ok(!sub.ids.includes(a.id), "l'id escluso non compare");
  assert.ok(!sub.text.includes(a.id), "neanche nel testo renderizzato");
});

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

test("extractUserTexts: solo i messaggi utente, testo concatenato", () => {
  const messages = [
    { role: "system", content: [{ type: "text", text: "rumore" }] },
    user("prima cosa"),
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    user("seconda cosa"),
  ];
  assert.deepEqual(extractUserTexts(messages), ["prima cosa", "seconda cosa"]);
});

test("buildTopicQuery: primo + ultimi due, deduplicati", () => {
  const q = buildTopicQuery([user("avvio"), user("tmp"), user("topic A"), user("topic B")]);
  assert.equal(q, "avvio topic A topic B");
  // Duplicati: il primo messaggio ripetuto tra i recenti non compare due volte.
  const q2 = buildTopicQuery([user("avvio"), user("avvio")]);
  assert.equal(q2, "avvio");
});

test("buildTopicQuery: nessun messaggio utente → null (non consuma tentativi)", () => {
  assert.equal(buildTopicQuery([]), null);
  assert.equal(buildTopicQuery([{ role: "assistant", content: [{ type: "text", text: "x" }] }]), null);
});

test("buildTopicQuery: oltre il limite restano i caratteri finali (topic corrente)", () => {
  const long = "x".repeat(INJECTION_QUERY_MAX_CHARS + 200);
  const q = buildTopicQuery([user(long), user("topic recente")]);
  assert.ok(q);
  assert.ok(q.length <= INJECTION_QUERY_MAX_CHARS + " topic recente".length);
  assert.ok(q.includes("topic recente"), "il topic corrente entra nella query");
});