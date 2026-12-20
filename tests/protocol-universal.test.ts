/**
 * Test di protocollo (spec §7): un agente generico usa Brain Archive SOLO
 * tramite il core (nessun import da ../src/plugin — nessuna dipendenza da
 * OpenCode). Copre: ciclo completo senza host, memoria condivisa tra agenti
 * con progetti diversi (boost ≠ esclusione), retrieval associativo
 * cross-dominio, garanzie epistemiche (nessuna promozione automatica, archi
 * proposed che restano tali).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openBrain,
  createMemory,
  createEdge,
  captureContent,
  reflect,
  recordVerification,
  listEdges,
  searchSubgraph,
} from "../src/core/index.ts";
import { FakeProvider, prov } from "./helpers.ts";

const reflectJson = (memories: Array<Record<string, unknown>>, edges: Array<Record<string, unknown>> = []) =>
  JSON.stringify({ memories, edges, aliases: [] });

const allIds = (sub: ReturnType<typeof searchSubgraph>) => [
  ...sub.seeds.map((s) => s.memory.id),
  ...sub.expanded.map((m) => m.id),
];

test("protocollo 1: un agente generico usa Brain senza OpenCode (cattura → riflessione → retrieval)", async () => {
  const db = openBrain();
  captureContent(db, {
    sessionId: "s1",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/i2c.md",
    content: "Datasheet: il bus I2C supporta il fast mode a 400kHz",
  });
  const provider = new FakeProvider([
    reflectJson([{ kind: "knowledge", content: "Il bus I2C supporta il fast mode a 400kHz" }]),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "s1",
    transcript: "user: controlla il datasheet I2C\nassistant: fast mode 400kHz confermato",
    acquisitions: true,
  });
  assert.equal(result.memories.length, 1);
  assert.equal(result.acquisitionsProcessed, 1, "l'estratto acquisito è stato assimilato");

  const sub = searchSubgraph(db, { query: "I2C fast mode 400kHz" });
  assert.ok(allIds(sub).includes(result.memories[0]!.id), "la memoria riflessa è recuperabile");
});

test("protocollo 2: Build recupera le memorie create nelle sessioni Storming", () => {
  const db = openBrain();
  createMemory(db, {
    kind: "knowledge",
    content: "Il grafo associativo migliora il retrieval cross-dominio tra progetti",
    project: "brainstorming",
    provenance: prov(),
  });
  // Sessione "Build" con progetto diverso: il boost non esclude il resto.
  const sub = searchSubgraph(db, { query: "grafo associativo retrieval", project: "coding" });
  assert.ok(sub.seeds.length > 0, "una memoria di un altro progetto resta raggiungibile");
});

test("protocollo 3: Storming recupera le memorie create nelle sessioni Build", () => {
  const db = openBrain();
  createMemory(db, {
    kind: "procedure",
    content: "Per measure del decode su ROCm usare lo harness di benchmark nativo",
    project: "coding",
    provenance: prov(),
  });
  const sub = searchSubgraph(db, { query: "benchmark decode ROCm", project: "brainstorming" });
  assert.ok(sub.seeds.length > 0);
});

test("protocollo 5: il retrieval associativo attraversa i domini (grafo, non solo parole)", () => {
  const db = openBrain();
  const a = createMemory(db, {
    kind: "knowledge",
    content: "La cache KV di Loom abilita il prompt caching su Strix Halo",
    project: "gpu",
    provenance: prov(),
  });
  const b = createMemory(db, {
    kind: "knowledge",
    content: "Gli aromi grassosi si conservano meglio sott'olio in dispensa",
    project: "cucina",
    provenance: prov(),
  });
  createEdge(db, { fromId: a.id, toId: b.id, relation: "analogia-di", provenance: prov() });

  const sub = searchSubgraph(db, { query: "cache KV Loom Strix Halo", maxHops: 1 });
  assert.ok(allIds(sub).includes(a.id), "seed nel proprio dominio");
  assert.ok(
    sub.expanded.some((m) => m.id === b.id),
    "la conoscenza di un altro dominio è raggiungibile via grafo",
  );
  assert.equal(sub.hopOf.get(b.id), 1);
});

test("protocollo 6: le ipotesi non vengono promosse automaticamente a fatti", async () => {
  const db = openBrain();
  const content = "Il protocollo X potrebbe usare il canale Y come backup";
  const provider = new FakeProvider([
    reflectJson([{ kind: "knowledge", content, epistemic: "hypothesis" }]),
    reflectJson([{ kind: "knowledge", content, epistemic: "hypothesis" }]),
  ]);
  const r1 = await reflect(db, provider, { sessionId: "s1", transcript: "ipotesi: canale Y" });
  const r2 = await reflect(db, provider, { sessionId: "s2", transcript: "ripresa: canale Y" });
  assert.equal(r1.memories[0]!.epistemic, "hypothesis");
  assert.equal(
    r2.memories[0]!.epistemic,
    "hypothesis",
    "la ripetizione del contenuto in un'altra sessione non aumenta la certezza",
  );

  // La promozione a `verified` è una scrittura tracciata con prove identificabili.
  const promoted = recordVerification(db, {
    memoryId: r1.memories[0]!.id,
    verdict: "confirm",
    sourceRefs: ["sessione:s1#msg:3"],
  });
  assert.equal(promoted.memory.epistemic, "verified");
  assert.equal(promoted.verification.verdict, "confirm");
  assert.deepEqual(promoted.verification.sourceRefs, ["sessione:s1#msg:3"]);
});

test("protocollo 7: le relazioni proposte mantengono il proprio stato", async () => {
  const db = openBrain();
  const a = createMemory(db, { kind: "knowledge", content: "alpha", provenance: prov() });
  const b = createMemory(db, { kind: "knowledge", content: "beta", provenance: prov() });
  const edge = createEdge(db, { fromId: a.id, toId: b.id, relation: "relates", provenance: prov() });
  assert.equal(edge.status, "proposed");

  const provider = new FakeProvider([
    reflectJson(
      [
        { kind: "outcome", content: "risultato gamma" },
        { kind: "knowledge", content: "conoscenza delta" },
      ],
      [{ from: "new:0", to: "new:1", relation: "validato-da" }],
    ),
  ]);
  const r = await reflect(db, provider, { sessionId: "s1", transcript: "gamma validato da delta" });
  const reflectedEdges = listEdges(db, r.memories[0]!.id);
  assert.ok(reflectedEdges.length >= 1);
  for (const e of reflectedEdges) {
    assert.equal(e.status, "proposed", "gli archi riflessi nascono proposed: il modello non si auto-certifica");
  }

  // Nessun retrieval o lettura li promocele.
  const sub = searchSubgraph(db, { query: "gamma delta" });
  assert.ok(sub.edges.length > 0);
  assert.ok(sub.edges.every((e) => e.status === "proposed"));
});