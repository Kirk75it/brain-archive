/**
 * brain-archive — test della disciplina epistemica esplorativa (dottrina v4;
 * le garanzie verificate qui sono invariate anche in v5, estensione additiva).
 *
 * Coprono i casi di test richiesti dal progetto Storming 1 (§6):
 *  1. congettura senza prove viene conservata;
 *  2. ipotesi controversa conservata senza promozione a fatto;
 *  3. ipotesi confutata resta consultabile con la propria storia;
 *  4. due conoscenze di domini diversi collegate da un'ipotesi esplorativa;
 *  5. la ripetizione in più sessioni non promuove a fatto;
 *  6. (livello dottrina) le idee dell'utente hanno lo stesso rigore epistemico;
 *  7. ipotesi senza conferma dell'utente viene conservata;
 *  8. il `verified` richiede conferma: la promozione è una scrittura DB tracciata;
 *  9. senza conferma il fatto non viene promosso a `verified`;
 * 13. provenienza documentale degli estratti acquisiti (source_ref).
 *
 * I casi conversazionali (6, 7, 8–9 dal lato del modello, 10–12, 14) sono
 * verificati in sessione Storming viva e riportati nella relazione tecnica.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { createMemory, getMemory } from "../src/core/memories.ts";
import { listEdges } from "../src/core/edges.ts";
import { recordVerification, listVerifications } from "../src/core/verifications.ts";
import { searchSubgraph } from "../src/core/search.ts";
import { reflect } from "../src/core/reflect.ts";
import { DOCTRINE_VERSION } from "../src/core/doctrine.ts";
import { createCaptureHook } from "../src/plugin/capture.ts";
import { listAcquisitions } from "../src/core/acquisition.ts";
import { FakeProvider, prov } from "./helpers.ts";

function jsonBody(obj: unknown): string {
  return JSON.stringify(obj);
}

function systemPromptOf(provider: FakeProvider, call = 0): string {
  return provider.calls[call]![0]!.content;
}

// 1. Una congettura senza prove viene conservata.
test("epistemica 1: congettura senza prove conservata come hypothesis, attiva e recuperabile", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({
      memories: [
        {
          kind: "knowledge",
          content:
            "Congettura: il ritmo cardiaco variabile potrebbe correlare con la flessibilità cognitiva in anziani attivi. Nessuna prova ancora.",
          epistemic: "hypothesis",
          tags: ["congettura", "cuore-cervello"],
        },
      ],
      edges: [],
      aliases: [],
    }),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "sess-congettura",
    transcript:
      "utente: ho un'intuizione: il cuore e il cervello potrebbero essere collegati dal ritmo\nassistente: [congettura] formulata senza prove al momento",
  });

  assert.equal(result.stats.memoriesCreated, 1);
  const m = getMemory(db, result.memories[0]!.id)!;
  assert.equal(m.epistemic, "hypothesis", "la congettura resta hypothesis, non viene promossa");
  assert.equal(m.lifecycle, "active");
  assert.match(m.content, /Congettura:/);

  // recuperabile via retrieval associativo
  const sub = searchSubgraph(db, { query: "congettura ritmo cardiaco flessibilità" });
  assert.ok(
    sub.seeds.some((s) => s.memory.id === m.id) || sub.expanded.some((e) => e.id === m.id),
    "la congettura è recuperabile con brain_search",
  );
});

// 2. Un'ipotesi controversa viene conservata senza essere promossa a fatto.
test("epistemica 2: ipotesi controversa conservata come disputed, mai promossa", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({
      memories: [
        {
          kind: "knowledge",
          content:
            "Interpretazione controversa: alcuni studiosi attribuiscono l'aumento delle diagnosi di ADHD adulti a fattori sociali, altri a bias diagnostici. Argomenti contrari: gli studi longitudinali mostrano stabilità dei sintomi.",
          epistemic: "disputed",
          tags: ["controversa", "adulti"],
        },
      ],
      edges: [],
      aliases: [],
    }),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "sess-controversa",
    transcript: "discussione su ADHD adulti: due interpretazioni in conflitto",
  });

  const m = getMemory(db, result.memories[0]!.id)!;
  assert.equal(m.epistemic, "disputed", "resta disputed, non diventa fatto");
  assert.equal(m.lifecycle, "active");
  assert.match(m.content, /Argomenti contrari/, "gli argomenti contrari restano nel contenuto");
});

// 3. Un'ipotesi confutata resta consultabile con la propria storia.
test("epistemica 3: confutazione traccia la storia: refuted + verifica con riferimenti", () => {
  const db = openBrain();
  const m = createMemory(db, {
    kind: "knowledge",
    content:
      "Ipotesi: il caffè aumenta la memoria a lungo termine. Motivo della confutazione: esperimento controllato su 200 soggetti non mostra effetto (p=0.62).",
    epistemic: "hypothesis",
    provenance: prov({ sessionId: "sess-confutata" }),
  });

  const { memory } = recordVerification(db, {
    memoryId: m.id,
    verdict: "refute",
    sourceRefs: ["sess-confutata:msg-9", "sess-confutata:msg-12"],
  });

  assert.equal(memory.epistemic, "refuted");
  assert.equal(memory.lifecycle, "active", "smentita ≠ disattivazione: resta consultabile");
  const verifications = listVerifications(db, m.id);
  assert.equal(verifications.length, 1);
  assert.equal(verifications[0]!.verdict, "refute");
  assert.deepEqual(verifications[0]!.sourceRefs, ["sess-confutata:msg-9", "sess-confutata:msg-12"]);
  assert.match(getMemory(db, m.id)!.content, /Motivo della confutazione/, "il motivo resta nel contenuto");
});

// 4. Due conoscenze di domini diversi collegate attraverso un'ipotesi esplorativa.
test("epistemica 4: associazione cross-dominio via ipotesi esplorativa (arco proposed)", async () => {
  const db = openBrain();
  const neuro = createMemory(db, {
    kind: "knowledge",
    content: "La plasticità sinaptica uditiva si sviluppa nella musica nei primi dieci anni.",
    domain: "neuroscienze",
    provenance: prov({ sessionId: "sess-xdom-a" }),
  });
  const musica = createMemory(db, {
    kind: "knowledge",
    content: "La struttura ritmica del jazz condivide patterns di previsione con il parlato.",
    domain: "musica",
    provenance: prov({ sessionId: "sess-xdom-b" }),
  });

  const provider = new FakeProvider([
    jsonBody({
      memories: [
        {
          kind: "knowledge",
          content:
            "Ipotesi esplorativa: la previsione ritmica nel jazz e la plasticità uditiva condividono lo stesso circuito predittivo — analogia speculativa tra musica e neurosviluppo.",
          epistemic: "hypothesis",
        },
      ],
      edges: [
        { from: "new:0", to: neuro.id, relation: "analogo-a" },
        { from: "new:0", to: musica.id, relation: "analogo-a" },
      ],
      aliases: [],
    }),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "sess-xdom",
    transcript: "collegamento speculativo tra jazz e plasticità uditiva",
    contextLimit: 10,
  });

  const link = getMemory(db, result.memories[0]!.id)!;
  assert.equal(link.epistemic, "hypothesis", "l'ipotesi esplorativa non è un fatto");
  const edges = listEdges(db, link.id);
  assert.equal(edges.length, 2);
  for (const e of edges) {
    assert.equal(e.status, "proposed", "gli archi esplorativi nascono proposed, non supported");
  }
  const targets = edges.map((e) => e.toId).sort();
  assert.deepEqual(targets, [musica.id, neuro.id].sort());
});

// 5. Una congettura ripetuta in più sessioni non diventa automaticamente un fatto.
test("epistemica 5: la ripetizione tra sessioni non promuove (invariante + dottrina)", async () => {
  const db = openBrain();
  const idea =
    "Congettura: la memoria associativa tra domini distanti migliora la creatività laterale.";

  // sessione 1
  const p1 = new FakeProvider([
    jsonBody({ memories: [{ kind: "knowledge", content: idea, epistemic: "hypothesis" }], edges: [], aliases: [] }),
  ]);
  const r1 = await reflect(db, p1, { sessionId: "sess-rep-1", transcript: "ipotesi su creatività" });

  // sessione 2: la stessa idea riappare
  const p2 = new FakeProvider([
    jsonBody({ memories: [{ kind: "knowledge", content: idea, epistemic: "hypothesis" }], edges: [], aliases: [] }),
  ]);
  const r2 = await reflect(db, p2, { sessionId: "sess-rep-2", transcript: "di nuovo la stessa idea" });

  const m1 = getMemory(db, r1.memories[0]!.id)!;
  const m2 = getMemory(db, r2.memories[0]!.id)!;
  assert.equal(m1.epistemic, "hypothesis", "la memoria originale non viene promossa dalla ripetizione");
  assert.equal(m2.epistemic, "hypothesis", "neppure la copia riproposta nasce come fatto");
  assert.notEqual(m1.epistemic, "verified");
  assert.notEqual(m2.epistemic, "verified");

  // la dottrina lo vieta esplicitamente al modello
  assert.match(systemPromptOf(p2), /aumentano il grado di certezza/, "regola anti-ripetizione nel prompt");
  assert.match(systemPromptOf(p2), new RegExp(`dottrina v${DOCTRINE_VERSION}`));
});

// 6. (livello dottrina) Le idee dell'utente hanno lo stesso rigore delle idee del modello.
test("epistemica 6: parità epistemica e neutralità verso consenso/dissenso nel prompt", async () => {
  const db = openBrain();
  const provider = new FakeProvider([jsonBody({ memories: [], edges: [], aliases: [] })]);
  await reflect(db, provider, { sessionId: "sess-parita", transcript: "x" });

  const sys = systemPromptOf(provider);
  assert.match(sys, /stesso rigore epistemico/, "le idee dell'utente non sono fattuali per dichiarazione");
  assert.match(sys, /non privilegiare\s+né il consenso dominante né il dissenso/, "né consenso né dissenso privilegiati");
});

// 7. Un'ipotesi generata dal modello è conservata anche senza conferma dell'utente.
test("epistemica 7: ipotesi del modello conservata senza conferma dell'utente", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({
      memories: [
        {
          kind: "knowledge",
          content: "Ipotesi del modello: la frammentazione delle letture online indebolisce la lettura profonda.",
          epistemic: "hypothesis",
        },
      ],
      edges: [],
      aliases: [],
    }),
  ]);
  // transcript senza alcuna conferma dell'utente
  const result = await reflect(db, provider, {
    sessionId: "sess-noconf",
    transcript: "modello:=formulo un'ipotesi; utente: continua pure",
  });

  const m = getMemory(db, result.memories[0]!.id)!;
  assert.equal(m.epistemic, "hypothesis");
  assert.equal(m.lifecycle, "active", "non scartata per mancanza di conferma");
});

// 8. Un fatto supportato da evidenze richiede conferma: la promozione è scrittura DB tracciata.
test("epistemica 8: verified richiede conferma — la promozione è una scrittura con prove", () => {
  const db = openBrain();
  const m = createMemory(db, {
    kind: "outcome",
    content: "Fatto da consolidare: il tool X produce output Y nel contesto Z.",
    epistemic: "hypothesis",
    provenance: prov({ sessionId: "sess-fatto" }),
  });
  assert.equal(m.epistemic, "hypothesis");

  // la conferma dell'utente (con le prove che la supportano) è il ponte verso verified:
  // una scrittura DB tracciata, non una richiesta testuale senza effetto.
  const { memory, verification } = recordVerification(db, {
    memoryId: m.id,
    verdict: "confirm",
    sourceRefs: ["sess-fatto:msg-4"],
  });
  assert.equal(memory.epistemic, "verified");
  assert.equal(verification.verdict, "confirm");
  assert.deepEqual(verification.sourceRefs, ["sess-fatto:msg-4"]);

  // e la dottrina lo vieta al modello senza entrambe le condizioni
  const p = new FakeProvider([jsonBody({ memories: [], edges: [], aliases: [] })]);
  void reflect(openBrain(), p, { sessionId: "s", transcript: "x" });
  const sys = systemPromptOf(p);
  assert.match(sys, /ENTRAMBE le condizioni/);
  assert.match(sys, /confermato esplicitamente/);
  assert.match(sys, /fonte o prova\s+identificabile/);
});

// 9. Senza conferma il fatto non viene promosso a verified.
test("epistemica 9: senza conferma il fatto non viene promosso a verified", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    jsonBody({
      memories: [
        {
          kind: "outcome",
          content: "Fatto discusso ma mai confermato dall'utente.",
          epistemic: "hypothesis",
        },
      ],
      edges: [],
      aliases: [],
    }),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "sess-nopromozione",
    transcript: "discussion di un fatto; l'utente non lo conferma mai",
  });
  const m = getMemory(db, result.memories[0]!.id)!;
  assert.equal(m.epistemic, "hypothesis");
  assert.notEqual(m.epistemic, "verified");

  // la dottrina esclude la promozione senza conferma
  assert.match(systemPromptOf(provider), /Senza conferma il fatto\s+non viene promosso/);
});

// 13. Le informazioni tratte dagli allegati mantengono la provenienza documentale.
test("epistemica 13: la cattura di un file letto conserva source_ref (provenienza)", () => {
  const db = openBrain();
  const hook = createCaptureHook({ db });
  hook.onToolAfter({
    status: "completed",
    tool: "read",
    sessionID: "sess-doc",
    messageID: "msg-1",
    id: "call-1",
    input: { path: "D:/docs/appalto-nota.txt" },
    result: { content: "Contenuto del documento con il fatto Z." },
  });

  const acq = listAcquisitions(db, "sess-doc");
  assert.equal(acq.length, 1);
  assert.equal(acq[0]!.sourceRef, "D:/docs/appalto-nota.txt", "la fonte documentale è tracciata");
  assert.equal(acq[0]!.sourceKind, "file");
  assert.match(acq[0]!.content, /fatto Z/);

  // e la dottrina esige la citazione della fonte nelle memorie assimilate
  const p = new FakeProvider([jsonBody({ memories: [], edges: [], aliases: [] })]);
  void reflect(openBrain(), p, { sessionId: "s", transcript: "x" });
  assert.match(systemPromptOf(p), /source_ref/, "le sintesi citano la fonte");
});