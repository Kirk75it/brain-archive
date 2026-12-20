/**
 * Test comportamentali delle capacità esplorative (spec «Integrazione capacità
 * Storming», §6):Plain, Build e Storming esercitano le capacità SOLO tramite
 * il core — nessuna dipendenza da OpenCode, nessuna simulazione del modello
 * reale (qui i risultati del pass di riflessione sono deterministici via
 * FakeProvider: si verifica cosa il SISTEMA conserva e garantisce; il
 * comportamento del modello vero è in tests/real-model-reflect.test.ts).
 *
 * Mappatura casi spec:
 *  T1 Plain recupera memoria Storming            T6 Storming invariato → git del repo storming-agent (verifica esterna)
 *  T2 Plain associazione cross-dominio          T7 relazione cross-domain senza id esterni
 *  T3 Plain formula+conserva ipotesi             T8 relazione esplorativa resta proposed
 *  T4 Build recupera+usa conoscenza altrui       T9 contraddizione conservata, niente cancellazione
 *  T5 Build contribuisce conoscenza generalizz.  T10 provenienza registrata
 *  T11 reflection non duplica acquisizioni       T12 protocollo globale in nuove sessioni → meccanismo verificato (AGENTS.md globale caricato + iniezione per sessione in plugin-setup.test.ts); sessione live automatizzata = limite dichiarato
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openBrain,
  createMemory,
  createEdge,
  captureContent,
  reflect,
  getMemory,
  listEdges,
  listRuns,
  searchSubgraph,
} from "../src/core/index.ts";
import { FakeProvider, prov } from "./helpers.ts";

const reflectJson = (memories: Array<Record<string, unknown>>, edges: Array<Record<string, unknown>> = []) =>
  JSON.stringify({ memories, edges, aliases: [] });

const allIds = (sub: ReturnType<typeof searchSubgraph>) => [
  ...sub.seeds.map((s) => s.memory.id),
  ...sub.expanded.map((m) => m.id),
];

// T1 — Plain recupera una memoria creata in una sessione Storming.
test("T1: Plain recupera la memoria di una sessione Storming (DB unico, boost ≠ esclusione)", () => {
  const db = openBrain();
  createMemory(db, {
    kind: "knowledge",
    content: "Congettura: il graph retrieval supera il solo keyword search nel brainstorming tecnico",
    project: "storming",
    provenance: prov({ sessionId: "sess-storming-1" }),
  });
  // Plain cerca senza filtri di progetto: il patrimonio è globale.
  const sub = searchSubgraph(db, { query: "graph retrieval brainstorming" });
  assert.ok(sub.seeds.length > 0, "Plain attinge alle conoscenze di Storming");
});

// T2 — Plain formula un'associazione cross-dominio e la conserva (proposed).
test("T2: Plain formula un'associazione cross-dominio; il retrieval la percorre", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    reflectJson(
      [
        {
          kind: "knowledge",
          content: "Pattern: la compressione a batch riduce il costo per token su Strix Halo",
          epistemic: "inferred",
        },
        {
          kind: "knowledge",
          content: "Pattern analogo in cucina: il sous-vide a bassa temperatura concentra gli aromi",
          epistemic: "hypothesis",
        },
      ],
      [{ from: "new:0", to: "new:1", relation: "analogia-strutturale" }],
    ),
  ]);
  const r = await reflect(db, provider, {
    sessionId: "s-plain",
    transcript: "sessione Plain: brainstorming GPU + cucina",
  });
  const edges = listEdges(db, r.memories[0]!.id);
  assert.ok(
    edges.some((e) => e.relation === "analogia-strutturale" && e.status === "proposed"),
    "l'analogia cross-dominio è proposta e resta proposed",
  );
  // Dal dominio GPU si raggiunge quello cucina percorrendo il grafo.
  const sub = searchSubgraph(db, { query: "compressione batch token", maxHops: 1 });
  assert.ok(
    sub.expanded.some((m) => m.id === r.memories[1]!.id),
    "l'associazione porta all'altro dominio (esplorazione associativa)",
  );
});

// T3 — Plain formula una congettura e la vede conservata con stato corretto.
test("T3: Plain conserva una congettura con stato epistemico corretto (mai promossa)", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    JSON.stringify({
      memories: [
        {
          kind: "knowledge",
          content: "congettura: il bandwidth di memoria limita il decode prima del compute",
          epistemic: "hypothesis",
          tags: ["congettura"],
        },
      ],
      edges: [],
      aliases: [],
    }),
  ]);
  const r = await reflect(db, provider, {
    sessionId: "s-plain-2",
    transcript: "user: perché il decode rallenta?\nassistant: congettura: bandwidth-bound",
  });
  assert.equal(r.memories[0]!.epistemic, "hypothesis", "la congettura è conservata, non scartata né promossa");
});

// T4 — Build recupera e usa (approfondisce) una conoscenza di un altro agente.
test("T4: Build recupera e approfondisce una conoscenza creata da Storming", () => {
  const db = openBrain();
  const m = createMemory(db, {
    kind: "procedure",
    content: "Per validare una patch ROCm: suite test + typecheck + benchmark harness",
    project: "storming",
    provenance: prov({ sessionId: "sess-storming-2" }),
  });
  const sub = searchSubgraph(db, { query: "validare patch ROCm benchmark", project: "coding" });
  assert.ok(allIds(sub).includes(m.id), "il boost di progetto non esclude la conoscenza altrui");
  const full = getMemory(db, m.id)!;
  assert.equal(full.content, m.content, "brain_get: la memoria completa è consultabile e usabile");
});

// T5 — Build contribuisce una conoscenza generalizzabile, raggiungibile dagli altri.
test("T5: il contributo di Build è esplorabile da Storming (conoscenza generalizzabile)", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    reflectJson([
      {
        kind: "knowledge",
        content: "Le patch ROCm vanno misurate con harness nativo, non con test unitari",
        epistemic: "observed",
      },
    ]),
  ]);
  const r = await reflect(db, provider, {
    sessionId: "s-build",
    transcript: "Build: misurazione harness su ROCm",
    project: "coding",
  });
  const sub = searchSubgraph(db, { query: "misurare patch ROCm harness", project: "storming" });
  assert.ok(
    allIds(sub).includes(r.memories[0]!.id),
    "la conoscenza prodotta da Build è raggiungibile da Storming",
  );
});

// T7 — Relazione cross-dominio senza id esterni (i ref new:N si risolvono nell'output).
test("T7: relazione cross-domain creata senza id esterni (new:N risolti nell'output)", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    reflectJson(
      [
        { kind: "knowledge", content: "La cache KV abilita il prompt caching su Strix Halo", epistemic: "observed" },
        { kind: "knowledge", content: "La conservazione sott'olio concentra gli aromi: pattern di concentrazione trasferibile", epistemic: "hypothesis" },
      ],
      [{ from: "new:0", to: "new:1", relation: "illumina" }],
    ),
  ]);
  const r = await reflect(db, provider, { sessionId: "s-xdom", transcript: "associazione GPU ↔ cucina" });
  const edges = listEdges(db, r.memories[0]!.id);
  assert.ok(
    edges.some((e) => e.toId === r.memories[1]!.id && e.relation === "illumina"),
    "l'arco cross-dominio è creato dai soli ref dell'output",
  );
});

// T8 — L'associazione esplorativa resta proposed: nessuna auto-certificazione.
test("T8: l'associazione esplorativa resta proposed dopo reflection e retrieval", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    reflectJson(
      [
        { kind: "outcome", content: "esperimento alpha riuscito" },
        { kind: "knowledge", content: "conoscenza beta correlata" },
      ],
      [{ from: "new:0", to: "new:1", relation: "correlata-a" }],
    ),
  ]);
  const r = await reflect(db, provider, { sessionId: "s-prop", transcript: "alpha correlata a beta" });
  for (const e of listEdges(db, r.memories[0]!.id)) {
    assert.equal(e.status, "proposed");
  }
  const sub = searchSubgraph(db, { query: "alpha beta correlata" });
  assert.ok(sub.edges.length > 0);
  assert.ok(sub.edges.every((e) => e.status === "proposed"), "il retrieval non promocele");
});

// T9 — La contraddizione è conservata: niente cancellazione della conoscenza precedente.
test("T9: la contraddizione conserva ENTRAMBE le conoscenze (nessuna cancellazione)", async () => {
  const db = openBrain();
  const old = createMemory(db, {
    kind: "knowledge",
    content: "Il decode di Qwen4 è compute-bound su Strix Halo",
    epistemic: "observed",
    project: "gpu",
    provenance: prov(),
  });
  const provider = new FakeProvider([
    JSON.stringify({
      memories: [
        {
          kind: "knowledge",
          content: "Misura: 52 tok/s con cache KV contro 31 senza — il collo di bottiglia sembra il bandwidth, non il compute",
          epistemic: "observed",
        },
      ],
      edges: [{ from: "new:0", to: old.id, relation: "contradicts" }],
      aliases: [],
    }),
  ]);
  const r = await reflect(db, provider, {
    sessionId: "s-crit",
    transcript: "nuova misura che contraddice il compute-bound",
  });
  const kept = getMemory(db, old.id)!;
  assert.equal(kept.epistemic, "observed", "la memoria contraddetta non viene riscritta");
  assert.equal(kept.lifecycle, "active", "né supersodata né cancellata: la contraddizione si conserva");
  const contradicts = listEdges(db, r.memories[0]!.id).filter((e) => e.relation === "contradicts");
  assert.ok(contradicts.length >= 1, "l'arco contradicts è proposto");
  assert.ok(contradicts.every((e) => e.status === "proposed"));
});

// T10 — Run log e provenienza completi su ogni scrittura di reflection.
test("T10: la riflessione registra run e provenienza completi", async () => {
  const db = openBrain();
  const provider = new FakeProvider([reflectJson([{ kind: "knowledge", content: "conoscenza tracciata" }])]);
  const r = await reflect(db, provider, {
    sessionId: "s-prov",
    transcript: "materiale da conservare",
    mode: "auto",
  });
  const m = getMemory(db, r.memories[0]!.id)!;
  assert.equal(m.provenance.sessionId, "s-prov");
  assert.equal(m.provenance.mode, "auto");
  assert.equal(m.provenance.provider, provider.name);
  assert.ok(m.provenance.sourceRefs.length > 0, "la provenienza porta riferimenti identificabili");
  assert.ok(m.provenance.capturedAt > 0);
  assert.ok(listRuns(db).some((run) => run.outcome === "ok"), "il run è tracciato nel run log");
});

// T11 — La reflection non duplica le acquisizioni tra pass (e il dedup globale regge).
test("T11: reflection incrementale — un estratto assimilato una volta sola", async () => {
  const db = openBrain();
  const cap = captureContent(db, {
    sessionId: "s-inc",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/a.md",
    content: "contenuto duplice",
  });
  const p1 = new FakeProvider([reflectJson([{ kind: "knowledge", content: "conoscenza da estratto" }])]);
  const r1 = await reflect(db, p1, { sessionId: "s-inc", transcript: "lettura di docs/a.md", acquisitions: true });
  assert.equal(r1.acquisitionsProcessed, 1, "prima presentazione dell'estratto");

  const p2 = new FakeProvider([reflectJson([{ kind: "knowledge", content: "conoscenza diversa" }])]);
  const r2 = await reflect(db, p2, { sessionId: "s-inc", transcript: "ulteriore lavoro", acquisitions: true });
  assert.equal(r2.acquisitionsProcessed, 0, "l'estratto già assimilato non viene ripresentato");

  // Dedup globale: stesso contenuto da un'altra fonte → stesso id, times_captured++.
  const cap2 = captureContent(db, {
    sessionId: "s-altro",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "docs/b.md",
    content: "contenuto duplice",
  });
  assert.equal(cap2.id, cap.id);
  assert.equal(cap2.duplicate, true);
});