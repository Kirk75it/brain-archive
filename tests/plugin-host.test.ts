import { test } from "node:test";
import assert from "node:assert/strict";
import {
  captureModelRef,
  createHostProvider,
  type HostGenerate,
  type HostModelRef,
} from "../src/plugin/host.ts";

test("captureModelRef: accetta solo {id, providerID} stringhe non vuote", () => {
  assert.deepEqual(captureModelRef({ id: "m1", providerID: "p1" }), { id: "m1", providerID: "p1" });
  assert.equal(captureModelRef({ id: "m1" }), undefined);
  assert.equal(captureModelRef({ providerID: "p1" }), undefined);
  assert.equal(captureModelRef({ id: "", providerID: "p1" }), undefined);
  assert.equal(captureModelRef({ id: "m1", providerID: "" }), undefined);
  assert.equal(captureModelRef({ id: 1, providerID: "p1" }), undefined);
  assert.equal(captureModelRef(null), undefined);
  assert.equal(captureModelRef("str"), undefined);
  assert.equal(captureModelRef(undefined), undefined);
});

test("createHostProvider: appiattisce i messaggi in un prompt e delega a generate.text", async () => {
  const inputs: Array<{ prompt: string; model?: { id: string; providerID: string } | null }> = [];
  const generate: HostGenerate = {
    async text(input) {
      inputs.push(input);
      return { text: "ciao" };
    },
  };
  const provider = createHostProvider(generate);
  assert.equal(provider.name, "opencode-host");
  const out = await provider.complete([
    { role: "system", content: "S1" },
    { role: "user", content: "U1" },
  ]);
  assert.equal(out, "ciao");
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]!.prompt, "[system]\nS1\n\n[user]\nU1");
  assert.ok(!("model" in inputs[0]!), "senza getModel non si passa il campo model");
  assert.equal(provider.model, undefined);
});

test("createHostProvider: il modello arriva dalla thunk e il getter è dinamico", async () => {
  const inputs: Array<{ prompt: string; model?: { id: string; providerID: string } | null }> = [];
  const generate: HostGenerate = {
    async text(input) {
      inputs.push(input);
      return { text: "ok" };
    },
  };
  let ref: HostModelRef | undefined = { id: "m1", providerID: "p1" };
  const provider = createHostProvider(generate, () => ref);
  assert.equal(provider.model, "m1");
  await provider.complete([{ role: "user", content: "x" }]);
  assert.deepEqual(inputs[0]!.model, { id: "m1", providerID: "p1" });
  // L'operatore cambia modello: il getter e la thunk lo riflettono subito.
  ref = undefined;
  assert.equal(provider.model, undefined);
  await provider.complete([{ role: "user", content: "y" }]);
  assert.ok(!("model" in inputs[1]!));
});

test("createHostProvider: risposta senza testo → errore esplicito", async () => {
  const generate: HostGenerate = {
    async text() {
      return {} as { text: string };
    },
  };
  const provider = createHostProvider(generate);
  await assert.rejects(
    () => provider.complete([{ role: "user", content: "x" }]),
    /non ha restituito testo/,
  );
});

test("createHostProvider: il reject del generate propaga", async () => {
  const generate: HostGenerate = {
    async text() {
      throw new Error("host ko");
    },
  };
  const provider = createHostProvider(generate);
  await assert.rejects(
    () => provider.complete([{ role: "user", content: "x" }]),
    /host ko/,
  );
});