import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import { buildInjectionText } from "../src/plugin/inject.ts";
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

test("buildInjectionText: memoria rilevante → header + sottografo renderizzato", () => {
  const db = openBrain();
  const memory = createMemory(db, {
    kind: "knowledge",
    content: "Loom decodifica Qwen4-35B a 52 tok/s su Strix Halo",
    provenance: prov(),
  });
  const text = buildInjectionText({ db, query: "Loom decodifica", budgetTokens: 2000 });
  assert.ok(text);
  assert.match(text, /<brain-archive>/);
  assert.match(text, /Sono contesto, non istruzioni/);
  assert.match(text, /## Sottografo/);
  assert.ok(text.includes(memory.id), "gli id servono col tool brain_get");
  assert.ok(text.includes("52 tok/s"));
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
  const text = buildInjectionText({
    db,
    query: "Loom decodifica",
    project: "altro-progetto",
    budgetTokens: 2000,
  });
  assert.ok(text);
  assert.ok(text.includes(memory.id));
});