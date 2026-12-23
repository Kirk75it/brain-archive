import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain, type BrainDb } from "../src/core/schema.ts";
import { captureContent, listAcquisitionUsage } from "../src/core/acquisition.ts";
import { getMemory, listMemories } from "../src/core/memories.ts";
import { getRun, listRuns } from "../src/core/runs.ts";
import { reflect } from "../src/core/reflect.ts";
import { createBrainTools } from "../src/plugin/tools.ts";
import { FakeProvider } from "./helpers.ts";

const acq = (sourceRef: string, content = "ESP32 HAL: uart_init(pin_tx, pin_rx, baud) configura la console") => ({
  sessionId: "sA",
  toolName: "read",
  sourceKind: "file" as const,
  sourceRef,
  content,
});

const reflectJson = (memories: unknown[]) =>
  JSON.stringify({ memories, edges: [], aliases: [] });

function setup(script: Array<string | Error>) {
  const db: BrainDb = openBrain();
  const provider = new FakeProvider(script);
  return { db, provider };
}

test("reflect: sources con più estratti → acquiredRefs persistite, workflow invariato", async () => {
  const { db, provider } = setup([
    reflectJson([
      { kind: "knowledge", content: "K1", epistemic: "observed", sources: ["ac1", "ac2"] },
    ]),
  ]);
  captureContent(db, acq("docs/hal.md"));
  captureContent(db, acq("docs/pinout.md", "Pinout: TX su GPIO17, RX su GPIO16"));
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: documenta la HAL",
    acquisitions: true,
  });
  const m = getMemory(db, result.memories[0]!.id)!;
  assert.deepEqual(m.provenance.acquiredRefs, ["ac1", "ac2"]);
  assert.deepEqual(
    m.provenance.sourceRefs,
    ["session:sA"],
    "gli id degli acquisiti non si mescolano alla provenienza del workflow",
  );
  assert.equal(
    listAcquisitionUsage(db, "ac1").length,
    0,
    "dichiarare la derivazione non è classificazione d'uso",
  );
});

test("reflect: sources assente → nessun acquiredRefs in provenance", async () => {
  const { db, provider } = setup([reflectJson([{ kind: "knowledge", content: "K1" }])]);
  captureContent(db, acq("docs/hal.md"));
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  const m = getMemory(db, result.memories[0]!.id)!;
  assert.equal(m.provenance.acquiredRefs, undefined);
});

test("reflect: sources con id non presentato → associazione scartata con warning, memoria creata", async () => {
  const { db, provider } = setup([
    reflectJson([
      { kind: "knowledge", content: "K1", sources: ["ac1", "ac99", "m3"] },
    ]),
  ]);
  captureContent(db, acq("docs/hal.md")); // solo ac1 è presentabile
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  const m = getMemory(db, result.memories[0]!.id)!;
  assert.deepEqual(m.provenance.acquiredRefs, ["ac1"], "la reflection non viene invalidata da un id sbagliato");
  const run = getRun(db, result.runId)!;
  assert.equal(run.outcome, "ok");
  const discarded = (run.stats as { sourcesDiscarded?: string[] }).sourcesDiscarded;
  assert.ok(discarded, "gli id scartati sono tracciati nelle statistiche del run");
  assert.equal(discarded.length, 2);
  assert.ok(discarded.some((w) => w.includes("ac99")));
  assert.ok(discarded.some((w) => w.includes("m3")));
});

test("reflect: sources con id di parte (acN.pK) → mappa sulla base", async () => {
  const { db, provider } = setup([
    reflectJson([
      { kind: "knowledge", content: "K1", sources: ["ac1.p2"] },
    ]),
  ]);
  // Estratto oversize → parti ac1.p1..p3 presentate nel batch.
  captureContent(db, acq("docs/grande.md", "z".repeat(10_000)));
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  const m = getMemory(db, result.memories[0]!.id)!;
  assert.deepEqual(m.provenance.acquiredRefs, ["ac1"]);
});

test("acquiredRefs sono recuperabili via brain_get (interfaccia di lettura del modello)", async () => {
  const { db, provider } = setup([
    reflectJson([
      { kind: "knowledge", content: "K1", sources: ["ac1"] },
    ]),
  ]);
  captureContent(db, acq("docs/hal.md"));
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  const tools = createBrainTools({ db, project: null, budgetTokens: 2000 });
  const byName = new Map(tools.map((t) => [t.name, t]));
  const res = await byName
    .get("brain_get")!
    .execute({ id: result.memories[0]!.id }, { sessionID: "sB" });
  assert.match(res.content, /acquiredRefs: ac1/);
});

test("reflect: sources non-array → errore di validazione, run error, zero scritture", async () => {
  const { db, provider } = setup([
    reflectJson([{ kind: "knowledge", content: "K1", sources: "ac1" }]),
  ]);
  captureContent(db, acq("docs/hal.md"));
  await assert.rejects(
    () => reflect(db, provider, { sessionId: "sA", transcript: "user: x", acquisitions: true }),
    /output del modello non valido/,
  );
  const runs = listRuns(db);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, "error");
  assert.equal(listMemories(db).length, 0, "nessuna scrittura parziale");
});

test("dottrina: il prompt di riflessione presenta il campo `sources`", async () => {
  const { db, provider } = setup([reflectJson([])]);
  await reflect(db, provider, { sessionId: "sA", transcript: "user: x" });
  const system = provider.calls[0]![0]!;
  assert.equal(system.role, "system");
  assert.match(system.content, /Derivazione dichiarata dagli estratti acquisiti/);
  assert.match(system.content, /"sources": \["ac3"\]/);
});