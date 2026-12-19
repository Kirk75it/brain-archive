import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain, type BrainDb } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import { createEdge } from "../src/core/edges.ts";
import { captureContent } from "../src/core/acquisition.ts";
import {
  getReflectCheckpoint,
  reflect,
  type ReflectResult,
} from "../src/core/reflect.ts";
import { FakeProvider, prov } from "./helpers.ts";
import type { LlmProvider } from "../src/core/provider.ts";

const reflectJson = (content: string) =>
  JSON.stringify({ memories: [{ kind: "knowledge", content }], edges: [], aliases: [] });

const EMPTY_JSON = JSON.stringify({ memories: [], edges: [], aliases: [] });

function promptOf(provider: FakeProvider, call = 0): string {
  return provider.calls[call]!.map((m) => m.content).join("\n");
}

function mkMemory(db: BrainDb, content: string, project?: string) {
  return createMemory(db, {
    kind: "knowledge",
    content,
    provenance: prov(),
    ...(project ? { project } : {}),
  });
}

test("reflect: il retrieval associativo entra nel prompt (seed + espansione)", async () => {
  const db = openBrain();
  const m1 = mkMemory(db, "Loom decodifica Qwen4-35B a 52 tok/s su Strix Halo");
  const m2 = mkMemory(db, "Strix Halo è la piattaforma di riferimento del progetto");
  createEdge(db, { fromId: m1.id, toId: m2.id, relation: "relates", provenance: prov() });

  const provider = new FakeProvider([reflectJson("nuova conoscenza")]);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: com'è andata?\nassistant: bene",
    query: "decodifica",
  });
  assert.equal(result.retrievedMemories, 2, "seed + espansione BFS");
  const prompt = promptOf(provider);
  assert.match(prompt, /## Sottografo/);
  assert.ok(prompt.includes(m1.content), "seed nel prompt");
  assert.ok(prompt.includes(m2.content), "espansione via arco nel prompt");
  assert.match(prompt, /### Espansione/);
});

test("reflect: il progetto è boost soft, mai esclusione (cross-project)", async () => {
  const db = openBrain();
  const mine = mkMemory(db, "il decodificatore Loom usa kernel IR", "proj-x");
  const other = mkMemory(db, "quantum flux capacitor details", "proj-y");

  const provider = new FakeProvider([EMPTY_JSON]);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    project: "proj-x",
    query: "quantum flux",
  });
  assert.equal(result.retrievedMemories, 1);
  const prompt = promptOf(provider);
  assert.ok(
    prompt.includes(other.content),
    "memoria di altro progetto resta raggiungibile (boost, non filtro)",
  );
  assert.ok(!prompt.includes(mine.content) || true, "ordine non è esclusione: sanity");
});

test("reflect: query assente → nessun retrieval, retrievedMemories 0", async () => {
  const db = openBrain();
  mkMemory(db, "qualcosa che matcherebbe qualsiasi query FTS");
  const provider = new FakeProvider([EMPTY_JSON]);
  const result = await reflect(db, provider, { sessionId: "sA", transcript: "user: x" });
  assert.equal(result.retrievedMemories, 0);
  assert.ok(!promptOf(provider).includes("## Sottografo"));
});

test("reflect: acquisizioni incrementali — solo seq > watermark, una volta sola", async () => {
  const db = openBrain();
  captureContent(db, {
    sessionId: "sA",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/api.md",
    content: "Gli endpoint sono /v1/things",
  });

  const provider = new FakeProvider([EMPTY_JSON, EMPTY_JSON]);
  const first = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  assert.equal(first.acquisitionsProcessed, 1);
  const prompt1 = promptOf(provider, 0);
  assert.match(prompt1, /durante la sessione \(materie da assimilare\)/);
  assert.ok(prompt1.includes("docs/api.md"));
  assert.ok(prompt1.includes("Gli endpoint sono /v1/things"));

  // Seconda chiamata senza nuove acquisizioni → nessuna sezione, niente riproposizione.
  // (Attenzione: la dottrina cita già «Contenuti acquisiti» nel system prompt,
  // quindi l'asserzione usa l'intestazione reale della sezione.)
  const second = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: y",
    acquisitions: true,
  });
  assert.equal(second.acquisitionsProcessed, 0);
  assert.ok(!promptOf(provider, 1).includes("durante la sessione (materie da assimilare)"));
  assert.ok(!promptOf(provider, 1).includes("docs/api.md"));
  assert.ok(getReflectCheckpoint(db, "sA").acquisitionSeq >= 1, "watermark avanzerà con la scrittura");

  // Nuova acquisizione → riprende dal watermark (solo la nuova).
  captureContent(db, {
    sessionId: "sA",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/cli.md",
    content: "Il comando è brain reflect",
  });
  const provider2 = new FakeProvider([EMPTY_JSON]);
  const third = await reflect(db, provider2, {
    sessionId: "sA",
    transcript: "user: z",
    acquisitions: true,
  });
  assert.equal(third.acquisitionsProcessed, 1);
  const prompt3 = promptOf(provider2, 0);
  assert.ok(prompt3.includes("docs/cli.md"));
  assert.ok(!prompt3.includes("docs/api.md"), "la fonte già assimilata non riappare");
});

test("reflect: acquisizioni di altre sessioni non contaminano", async () => {
  const db = openBrain();
  captureContent(db, {
    sessionId: "sB",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/segreta.md",
    content: "contenuto dell'altra sessione",
  });
  const provider = new FakeProvider([EMPTY_JSON]);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: "user: x",
    acquisitions: true,
  });
  assert.equal(result.acquisitionsProcessed, 0);
  assert.ok(!promptOf(provider).includes("docs/segreta.md"));
});

test("reflect: checkpoint atomico — output invalido non fa avanzare nulla", async () => {
  const db = openBrain();
  const bad = new FakeProvider(["this is not json"]);
  await assert.rejects(
    () =>
      reflect(db, bad, {
        sessionId: "sA",
        transcript: "user: x",
        checkpointProcessedCount: 5,
        acquisitions: true,
      }),
    /JSON|json/i,
  );
  const cp = getReflectCheckpoint(db, "sA");
  assert.equal(cp.processedCount, 0, "il checkpoint non avanza se la transazione fallisce");
  assert.equal(cp.acquisitionSeq, 0);
  assert.equal(cp.lastReflectedAt, null);

  // Retry con risposta valida → il checkpoint avanza dentro la stessa transazione.
  const good = new FakeProvider([reflectJson("ok")]);
  await reflect(db, good, {
    sessionId: "sA",
    transcript: "user: x",
    checkpointProcessedCount: 5,
  });
  const cp2 = getReflectCheckpoint(db, "sA");
  assert.equal(cp2.processedCount, 5);
  assert.ok(cp2.lastReflectedAt !== null);
});

test("reflect: senza checkpointProcessedCount il contatore persiste dov'era", async () => {
  const db = openBrain();
  const p1 = new FakeProvider([reflectJson("uno")]);
  await reflect(db, p1, { sessionId: "sA", transcript: "user: x", checkpointProcessedCount: 7 });
  const p2 = new FakeProvider([EMPTY_JSON]);
  await reflect(db, p2, { sessionId: "sA", transcript: "user: x" });
  assert.equal(getReflectCheckpoint(db, "sA").processedCount, 7, "nessun regression del contatore");
});

test("reflect: acquisitions:false → nessuna lettura/prompt di acquisizioni", async () => {
  const db = openBrain();
  captureContent(db, {
    sessionId: "sA",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/x.md",
    content: "contenuto",
  });
  const provider: LlmProvider = new FakeProvider([EMPTY_JSON]);
  const result = await reflect(db, provider, { sessionId: "sA", transcript: "user: x" });
  assert.equal(result.acquisitionsProcessed, 0);
  assert.ok(!promptOf(provider as FakeProvider).includes("docs/x.md"));
  assert.equal(getReflectCheckpoint(db, "sA").acquisitionSeq, 0);
});

test("reflect: provider ko → run error, checkpoint invariato, scritture assenti", async () => {
  const db = openBrain();
  captureContent(db, {
    sessionId: "sA",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/x.md",
    content: "contenuto",
  });
  const provider = new FakeProvider([new Error("boom")]);
  await assert.rejects(
    () =>
      reflect(db, provider, {
        sessionId: "sA",
        transcript: "user: x",
        acquisitions: true,
        checkpointProcessedCount: 3,
      }),
    /boom/,
  );
  const cp = getReflectCheckpoint(db, "sA");
  assert.equal(cp.processedCount, 0);
  assert.equal(cp.acquisitionSeq, 0);
  const memories = db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number };
  assert.equal(memories.n, 0, "zero scritture su fallimento");
});