import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory, getMemory } from "../src/core/memories.ts";
import { listVerifications, recordVerification } from "../src/core/verifications.ts";
import { prov } from "./helpers.ts";

function mk(db: BrainDb, content: string, epistemic?: Parameters<typeof createMemory>[1]["epistemic"]) {
  return createMemory(db, { kind: "error", content, provenance: prov(), epistemic });
}

test("confirm: hypothesis → verified", () => {
  const db = openBrain();
  const m = mk(db, "ipotesi", "hypothesis");
  const { memory, verification } = recordVerification(db, {
    memoryId: m.id,
    verdict: "confirm",
    sourceRefs: ["sess-1:msg-3"],
  });
  assert.equal(memory.epistemic, "verified");
  assert.equal(memory.lifecycle, "active");
  assert.equal(verification.verdict, "confirm");
  assert.deepEqual(verification.sourceRefs, ["sess-1:msg-3"]);
  assert.equal(verification.runId, null);
});

test("refute: la memoria resta active — smentita ≠ disattivazione", () => {
  // Caso limite richiesto dall'operatore: un tentativo fallito è un'esperienza
  // verificata e utile da conservare. La smentita non tocca il lifecycle.
  const db = openBrain();
  const m = mk(db, "pensavo che X causasse Y", "hypothesis");
  const { memory } = recordVerification(db, {
    memoryId: m.id,
    verdict: "refute",
    sourceRefs: ["sess-2:msg-9"],
  });
  assert.equal(memory.epistemic, "refuted");
  assert.equal(memory.lifecycle, "active");
  assert.equal(getMemory(db, m.id)!.lifecycle, "active");
});

test("confirm su refuted → disputed (evidenze in conflitto)", () => {
  const db = openBrain();
  const m = mk(db, "x", "refuted");
  const { memory } = recordVerification(db, {
    memoryId: m.id,
    verdict: "confirm",
    sourceRefs: ["sess-3:msg-1"],
  });
  assert.equal(memory.epistemic, "disputed");
  assert.equal(memory.lifecycle, "active");
});

test("refute su verified → disputed", () => {
  const db = openBrain();
  const m = mk(db, "x", "verified");
  const { memory } = recordVerification(db, {
    memoryId: m.id,
    verdict: "refute",
    sourceRefs: ["sess-4:msg-1"],
  });
  assert.equal(memory.epistemic, "disputed");
});

test("update: nessun cambio epistemico", () => {
  const db = openBrain();
  const m = mk(db, "x", "verified");
  const { memory, verification } = recordVerification(db, {
    memoryId: m.id,
    verdict: "update",
    sourceRefs: ["sess-5:msg-1"],
    runId: "r1",
  });
  assert.equal(memory.epistemic, "verified");
  assert.equal(verification.runId, "r1");
});

test("refute su observed → refuted (nessuno stato stabilito da contradire)", () => {
  const db = openBrain();
  const m = mk(db, "x"); // default observed
  const { memory } = recordVerification(db, {
    memoryId: m.id,
    verdict: "refute",
    sourceRefs: ["sess-6:msg-1"],
  });
  assert.equal(memory.epistemic, "refuted");
});

test("catena verifiche ordinata con refs e run id", () => {
  const db = openBrain();
  const m = mk(db, "x", "hypothesis");
  recordVerification(db, { memoryId: m.id, verdict: "confirm", sourceRefs: ["s1:m1"] });
  recordVerification(db, { memoryId: m.id, verdict: "update", sourceRefs: ["s2:m1"], runId: "r9" });
  recordVerification(db, { memoryId: m.id, verdict: "refute", sourceRefs: ["s3:m1", "s3:m2"] });
  const chain = listVerifications(db, m.id);
  assert.equal(chain.length, 3);
  assert.deepEqual(
    chain.map((v) => v.verdict),
    ["confirm", "update", "refute"],
  );
  assert.deepEqual(chain[2]!.sourceRefs, ["s3:m1", "s3:m2"]);
  assert.equal(chain[1]!.runId, "r9");
  // stato finale coerente: confirm→verified, refute su verified→disputed
  assert.equal(getMemory(db, m.id)!.epistemic, "disputed");
  assert.deepEqual(listVerifications(db, "mX"), []);
});

test("verifica su memoria inesistente → errore", () => {
  const db = openBrain();
  assert.throws(
    () => recordVerification(db, { memoryId: "mX", verdict: "confirm", sourceRefs: [] }),
    /inesistente/,
  );
});