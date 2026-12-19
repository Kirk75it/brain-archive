import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory, listMemories, getMemory } from "../src/core/memories.ts";
import { listEdges } from "../src/core/edges.ts";
import { listMemoriesByAlias } from "../src/core/aliases.ts";
import { getRun, listRuns } from "../src/core/runs.ts";
import { reflect } from "../src/core/reflect.ts";
import { DOCTRINE_VERSION } from "../src/core/doctrine.ts";
import { FakeProvider, prov } from "./helpers.ts";

const TRANSCRIPT = `utente: ho scoperto che Loom sul NPU fa decoding a 40 tok/s
assistente: confermato, con Qwen4-35B su Strix Halo il decode sale a 52 tok/s`;

function jsonBody(obj: unknown): string {
  return JSON.stringify(obj);
}

test("reflect: happy path — memorie, archi, alias, run ok", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({
      memories: [
        {
          kind: "knowledge",
          content: "Loom su Strix Halo decodifica Qwen4-35B a ~52 tok/s.",
          epistemic: "observed",
          tags: ["loom", "npu"],
        },
        {
          kind: "experience",
          content: "Il primo benchmark Loom NPU ha mostrato 40 tok/s di decode.",
        },
      ],
      edges: [{ from: "new:1", to: "new:0", relation: "example-of" }],
      aliases: [
        { text: "Loom", memory: "new:0" },
        { text: "Strix Halo", memory: "new:0" },
      ],
    }),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "sess-a",
    transcript: TRANSCRIPT,
    project: "brain",
  });

  assert.equal(result.stats.memoriesCreated, 2);
  assert.equal(result.stats.edgesProposed, 1);
  assert.equal(result.stats.aliasesAdded, 2);
  assert.equal(result.memories.length, 2);

  const [k, exp] = result.memories;
  assert.equal(k!.kind, "knowledge");
  assert.equal(k!.epistemic, "observed");
  assert.deepEqual(k!.tags, ["loom", "npu"]);
  assert.equal(k!.project, "brain");
  assert.equal(exp!.kind, "experience");
  assert.equal(exp!.epistemic, "hypothesis", "epistemic assente → default hypothesis");

  // provenienza completa su ogni memoria
  for (const m of result.memories) {
    assert.equal(m.provenance.sessionId, "sess-a");
    assert.deepEqual(m.provenance.sourceRefs, ["session:sess-a"]);
    assert.equal(m.provenance.mode, "manual");
    assert.equal(m.provenance.provider, "fake");
    assert.equal(m.provenance.runId, result.runId);
  }

  // arco proposed (il modello non si auto-certifica)
  const edges = listEdges(db, k!.id);
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.relation, "example-of");
  assert.equal(edges[0]!.status, "proposed");
  assert.equal(edges[0]!.fromId, exp!.id);
  assert.equal(edges[0]!.toId, k!.id);

  // alias molti-a-molti sulla nuova memoria
  assert.deepEqual(
    listMemoriesByAlias(db, "Loom").map((m) => m.id),
    [k!.id],
  );
  assert.deepEqual(
    listMemoriesByAlias(db, "Strix Halo").map((m) => m.id),
    [k!.id],
  );

  // run chiuso ok con stats (il batch singolo è tracciato nel run)
  const run = getRun(db, result.runId)!;
  assert.equal(run.outcome, "ok");
  assert.equal(run.provider, "fake");
  assert.deepEqual(run.stats, { ...result.stats, batch: 1, batches: 1, acquisitions: 0 });
  assert.equal(listRuns(db).length, 1);
});

test("reflect: il prompt contiene dottrina, transcript e contesto", async () => {
  const db = openBrain();
  // memoria esistente come contesto
  const existing = createMemory(db, {
    kind: "knowledge",
    content: "Esistenza: memoria precedente nel contesto.",
    provenance: prov(),
  });
  const provider = new FakeProvider([jsonBody({ memories: [], edges: [], aliases: [] })]);
  await reflect(db, provider, { sessionId: "sess-b", transcript: TRANSCRIPT });

  assert.equal(provider.calls.length, 1);
  const [system, user] = provider.calls[0]!;
  assert.match(system!.content, new RegExp(`dottrina v${DOCTRINE_VERSION}`));
  assert.match(user!.content, /Transcript da riflettere/);
  assert.ok(user!.content.includes(TRANSCRIPT.split("\n")[0]!));
  assert.ok(user!.content.includes(existing.id), "il contesto elenca le memorie esistenti per id");
});

test("reflect: recinzione ```json tollerata", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    "```json\n" +
      jsonBody({
        memories: [{ kind: "outcome", content: "Fatto: test recintato." }],
        edges: [],
        aliases: [],
      }) +
      "\n```",
  ]);
  const result = await reflect(db, provider, { sessionId: "sess-c", transcript: "x" });
  assert.equal(result.stats.memoriesCreated, 1);
  assert.equal(result.memories[0]!.kind, "outcome");
});

test("reflect: output vuoto → ok con statistiche a zero", async () => {
  const db = openBrain();
  const provider = new FakeProvider([jsonBody({ memories: [], edges: [], aliases: [] })]);
  const result = await reflect(db, provider, { sessionId: "sess-d", transcript: "rumore" });
  assert.equal(result.stats.memoriesCreated, 0);
  assert.equal(getRun(db, result.runId)!.outcome, "ok");
  assert.equal(listMemories(db).length, 0);
});

test("reflect: errore del provider → rethrow, run error, zero scritture", async () => {
  const db = openBrain();
  const provider = new FakeProvider([new Error("connection refused")]);
  await assert.rejects(
    reflect(db, provider, { sessionId: "sess-e", transcript: TRANSCRIPT }),
    /connection refused/,
  );
  const runs = listRuns(db);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, "error");
  assert.equal(listMemories(db).length, 0);
  assert.equal(listEdges(db, "mX").length, 0);
});

test("reflect: output non-JSON → run error, zero scritture", async () => {
  const db = openBrain();
  const provider = new FakeProvider(["non è JSON, è prosa del modello"]);
  await assert.rejects(
    reflect(db, provider, { sessionId: "sess-f", transcript: TRANSCRIPT }),
    /JSON non valido/,
  );
  assert.equal(listRuns(db)[0]!.outcome, "error");
  assert.equal(listMemories(db).length, 0);
});

test("reflect: output invalido → errori aggregati, run error, zero scritture", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({
      memories: [
        { kind: "conoscenza", content: "kind fuori vocabolario" }, // kind invalido
        { kind: "knowledge", content: "   " }, // content vuoto
        { kind: "outcome", content: "ok", epistemic: "certo" }, // epistemic invalido
      ],
      edges: [
        { from: "new:5", to: "new:0", relation: "x" }, // ref fuori range
        { from: "m999", to: "new:0", relation: "y" }, // memoria inesistente
        { from: "new:0", to: "new:0", relation: "z" }, // self-edge
        { from: "new:2", to: "new:0", relation: "  " }, // relation vuota
      ],
      aliases: [{ text: "boom", memory: "m998" }], // memoria inesistente
    }),
  ]);
  await assert.rejects(
    reflect(db, provider, { sessionId: "sess-g", transcript: TRANSCRIPT }),
    (err: Error) => {
      const msg = err.message;
      assert.match(msg, /output del modello non valido/);
      // Tutti gli errori devono essere riportati, non solo il primo:
      assert.match(msg, /memorie\[0\]\.kind/);
      assert.match(msg, /memorie\[1\]\.content/);
      assert.match(msg, /memorie\[2\]\.epistemic/);
      assert.match(msg, /edges\[0\]\.from/);
      assert.match(msg, /edges\[1\]\.from/);
      assert.match(msg, /edges\[2\]/);
      assert.match(msg, /edges\[3\]\.relation/);
      assert.match(msg, /aliases\[0\]\.memory/);
      return true;
    },
  );
  assert.equal(listRuns(db)[0]!.outcome, "error");
  assert.equal(listMemories(db).length, 0, "nessuna scrittura su output invalido");
});

test("reflect: transcript vuoto / sessionId vuoto → errore senza run", async () => {
  const db = openBrain();
  const provider = new FakeProvider([jsonBody({ memories: [], edges: [], aliases: [] })]);
  await assert.rejects(
    reflect(db, provider, { sessionId: "sess-h", transcript: "  " }),
    /transcript vuoto/,
  );
  await assert.rejects(
    reflect(db, provider, { sessionId: " ", transcript: "x" }),
    /sessionId obbligatorio/,
  );
  assert.equal(listRuns(db).length, 0, "input invalido → nessun run aperto");
  assert.equal(provider.calls.length, 0, "input invalido → nessuna chiamata al modello");
});

test("reflect: contextLimit e mode personalizzati", async () => {
  const db = openBrain();
  for (let i = 0; i < 5; i += 1) {
    createMemory(db, {
      kind: "knowledge",
      content: `memoria ${i}`,
      provenance: prov(),
    });
  }
  const provider = new FakeProvider([jsonBody({ memories: [], edges: [], aliases: [] })]);
  const result = await reflect(db, provider, {
    sessionId: "sess-i",
    transcript: "x",
    mode: "auto",
    contextLimit: 2,
  });
  const user = provider.calls[0]![1]!.content;
  // solo 2 memorie nel contesto (le più recenti)
  assert.match(user, /Memorie recenti/);
  const listed = user.split("\n").filter((l) => l.startsWith("- [m")).length;
  assert.equal(listed, 2);
  assert.equal(getRun(db, result.runId)!.mode, "auto");
});

test("reflect: sourceRefs personalizzati", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({ memories: [{ kind: "experience", content: "x" }], edges: [], aliases: [] }),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "sess-j",
    transcript: "x",
    sourceRefs: ["sess-j:msg-3", "sess-j:msg-4"],
  });
  assert.deepEqual(result.memories[0]!.provenance.sourceRefs, ["sess-j:msg-3", "sess-j:msg-4"]);
});

test("reflect: la memoria proposta è attiva e recuperabile", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({ memories: [{ kind: "procedure", content: "Procedura di test." }], edges: [], aliases: [] }),
  ]);
  const result = await reflect(db, provider, { sessionId: "sess-k", transcript: "x" });
  const m = getMemory(db, result.memories[0]!.id)!;
  assert.equal(m.lifecycle, "active");
  assert.equal(m.content, "Procedura di test.");
});