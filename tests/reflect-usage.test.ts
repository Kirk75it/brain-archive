import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain, type BrainDb } from "../src/core/schema.ts";
import { captureContent, listAcquisitionUsage } from "../src/core/acquisition.ts";
import { listMemories } from "../src/core/memories.ts";
import { listRuns } from "../src/core/runs.ts";
import { reflect } from "../src/core/reflect.ts";
import { FakeProvider } from "./helpers.ts";

const baseInput = {
  sessionId: "sA",
  toolName: "read",
  sourceKind: "file" as const,
  sourceRef: "docs/esp32-hal.md",
  content: "ESP32 HAL: uart_init(pin_tx, pin_rx, baud) configura la console di log",
};

const usageJson = (usage: unknown[]) =>
  JSON.stringify({
    memories: [{ kind: "knowledge", content: "K1", epistemic: "observed" }],
    edges: [],
    aliases: [],
    acquisition_usage: usage,
  });

function setup(script: Array<string | Error>) {
  const db: BrainDb = openBrain();
  const provider = new FakeProvider(script);
  return { db, provider };
}

test("reflect: classificazione con evidenze → righe con run e sessione", async () => {
  const { db, provider } = setup([
    usageJson([
      { acquisition: "ac1", classification: "applied", evidence: ["uart_init adattata nel main.c"] },
      { acquisition: "ac1", classification: "verified", evidence: ["test uart: PASS", "output 115200 ok"] },
    ]),
  ]);
  captureContent(db, baseInput);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: sistema la HAL\nassistant: uart_init in main.c, test PASS",
    acquisitions: true,
  });
  assert.equal(result.usageRecorded, 2);
  const rows = listAcquisitionUsage(db, "ac1");
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => r.classification),
    ["applied", "verified"],
  );
  assert.deepEqual(rows[0]!.evidence, ["uart_init adattata nel main.c"]);
  assert.deepEqual(rows[1]!.evidence, ["test uart: PASS", "output 115200 ok"]);
  assert.equal(rows[0]!.runId, result.runId, "la classificazione è tracciata al run");
  assert.equal(rows[0]!.sessionId, "sA");
  assert.ok(rows[0]!.createdAt > 0);
  assert.equal(rows[0]!.acquisitionId, "ac1");
});

test("reflect: id di parte (acN.pK) → classificazione sulla base (acN)", async () => {
  const { db, provider } = setup([
    usageJson([{ acquisition: "ac1.p2", classification: "used", evidence: ["valore copiato in config"] }]),
  ]);
  // Estratto oversize → parti ac1.p1..p3 nel prompt; la classificazione
  // vale una volta sola e mappa sulla base.
  captureContent(db, { ...baseInput, content: "z".repeat(10_000) });
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: continua",
    acquisitions: true,
  });
  assert.equal(result.usageRecorded, 1);
  const rows = listAcquisitionUsage(db, "ac1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.classification, "used");
  assert.deepEqual(rows[0]!.evidence, ["valore copiato in config"]);
});

test("reflect: classificazione non valida → errori aggregati, run error, zero scritture", async () => {
  const { db, provider } = setup([
    usageJson([
      { acquisition: "ac1", classification: "maybe", evidence: ["x"] },
      { acquisition: "ac99", classification: "used", evidence: [] },
      { acquisition: "ac1", classification: "verified" },
    ]),
  ]);
  captureContent(db, baseInput);
  await assert.rejects(
    () => reflect(db, provider, { sessionId: "sA", transcript: "user: x", acquisitions: true }),
    /output del modello non valido/,
  );
  const runs = listRuns(db);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, "error");
  assert.equal(listMemories(db).length, 0, "nessuna scrittura parziale");
  assert.equal(listAcquisitionUsage(db, "ac1").length, 0);
});

test("reflect: estratto non presentato nel batch → errore esplicito", async () => {
  const { db, provider } = setup([
    usageJson([{ acquisition: "ac7", classification: "used", evidence: ["x"] }]),
  ]);
  captureContent(db, baseInput); // solo ac1 è presentabile
  await assert.rejects(
    () => reflect(db, provider, { sessionId: "sA", transcript: "user: x", acquisitions: true }),
    /estratto non presentato in questo batch: ac7/,
  );
});

test("reflect: acquisition_usage assente → usageRecorded 0, resto invariato", async () => {
  const { db, provider } = setup([
    JSON.stringify({ memories: [{ kind: "knowledge", content: "K1" }], edges: [], aliases: [] }),
  ]);
  captureContent(db, baseInput);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  assert.equal(result.usageRecorded, 0);
  assert.equal(result.acquisitionsProcessed, 1);
  assert.equal(result.memories.length, 1);
  assert.equal(listAcquisitionUsage(db, "ac1").length, 0);
});

test("reflect: consulted senza evidence è ammesso; used senza no", async () => {
  const ok = setup([usageJson([{ acquisition: "ac1", classification: "consulted" }])]);
  captureContent(ok.db, baseInput);
  const r1 = await reflect(ok.db, ok.provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  assert.equal(r1.usageRecorded, 1);
  const rows = listAcquisitionUsage(ok.db, "ac1");
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.evidence, []);

  const bad = setup([usageJson([{ acquisition: "ac1", classification: "used" }])]);
  captureContent(bad.db, baseInput);
  await assert.rejects(
    () => reflect(bad.db, bad.provider, { sessionId: "sA", transcript: "user: x", acquisitions: true }),
    /evidence` è obbligatoria e non vuota per "used"/,
  );
  assert.equal(listAcquisitionUsage(bad.db, "ac1").length, 0);
});

test("reflect: evidence di soli spazi → trattata come vuota (errore per used)", async () => {
  const { db, provider } = setup([
    usageJson([{ acquisition: "ac1", classification: "applied", evidence: ["  ", ""] }]),
  ]);
  captureContent(db, baseInput);
  await assert.rejects(
    () => reflect(db, provider, { sessionId: "sA", transcript: "user: x", acquisitions: true }),
    /evidence` è obbligatoria e non vuota/,
  );
});