import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import {
  createMemory,
  getMemory,
  listMemories,
  supersede,
} from "../src/core/memories.ts";
import { listEdges } from "../src/core/edges.ts";
import { listRuns, getRun } from "../src/core/runs.ts";
import { consolidate, ensureSource, getSource, listSources } from "../src/core/consolidate.ts";
import { FakeProvider, prov } from "./helpers.ts";

function episodes(...pairs: Array<[number, string]>) {
  return pairs.map(([seq, content]) => ({ seq, content }));
}

function knowledgeJson(entries: Array<Record<string, unknown>>): string {
  return JSON.stringify({ knowledge: entries });
}

test("consolidate: happy path — esperienze per episodio + generalizzazione", async () => {
  const db = openBrain();
  const provider = new FakeProvider([
    knowledgeJson([
      {
        content: "Il deployment su Strix Halo richiede la quantizzazione Q4.",
        epistemic: "inferred",
        evidence: [1, 2],
      },
    ]),
  ]);
  const result = await consolidate(db, provider, {
    sessionId: "sess-1",
    episodes: episodes(
      [1, "tentativo A fallito: OOM"],
      [2, "tentativo B riuscito con Q4"],
      [3, "tentativo C riuscito con Q4"],
    ),
  });

  assert.equal(result.outcome, "ok");
  assert.equal(result.episodesProcessed, 3);
  assert.equal(result.watermarkFrom, 0);
  assert.equal(result.watermarkTo, 3);
  assert.equal(result.stats.experiences, 3);
  assert.equal(result.stats.knowledge, 1);
  assert.equal(result.stats.folds, 0);

  // esperienze: una per episodio, observed, tag source+seq
  const exps = listMemories(db, { kind: "experience" });
  assert.equal(exps.length, 3);
  for (const e of exps) {
    assert.equal(e.epistemic, "observed");
    assert.ok(e.tags.includes("source:sess-1"));
    assert.ok(
      e.tags.some((t) => /^seq:\d+$/u.test(t)),
      `ogni esperienza ha un tag seq: ${e.tags.join(", ")}`,
    );
  }
  assert.deepEqual(
    exps.map((e) => e.tags.find((t) => t.startsWith("seq:"))).sort(),
    ["seq:1", "seq:2", "seq:3"],
  );

  // conoscenza: tag knowledge + source, provenance con evidence refs
  const know = result.knowledge[0]!;
  assert.equal(know.kind, "knowledge");
  assert.equal(know.epistemic, "inferred");
  assert.deepEqual(know.tags, ["knowledge", "source:sess-1"]);
  assert.deepEqual(know.provenance.sourceRefs, ["session:sess-1", "sess-1:1", "sess-1:2"]);
  assert.equal(know.provenance.sessionId, "sess-1");

  // watermark avanzato + sorgente tracciata
  assert.equal(getSource(db, "sess-1")!.watermark, 3);
  assert.ok(getSource(db, "sess-1")!.lastProcessedAt != null);
  assert.equal(getRun(db, result.runId!)!.outcome, "ok");
});

test("consolidate: riesecuzione con gli stessi episodi → noop senza chiamata modello", async () => {
  const db = openBrain();
  const provider = new FakeProvider([knowledgeJson([])]);
  const eps = episodes([1, "episodio uno"], [2, "episodio due"]);
  const first = await consolidate(db, provider, { sessionId: "sess-2", episodes: eps });
  assert.equal(first.outcome, "ok");

  const second = await consolidate(db, provider, { sessionId: "sess-2", episodes: eps });
  assert.equal(second.outcome, "noop");
  assert.equal(second.runId, null);
  assert.equal(second.episodesProcessed, 0);
  assert.equal(second.stats.knowledge, 0);
  // nessuna seconda chiamata al modello, nessun secondo run
  assert.equal(provider.calls.length, 1);
  assert.equal(listRuns(db).length, 1);
  // le esperienze non vengono duplicate
  assert.equal(listMemories(db, { kind: "experience" }).length, 2);
});

test("consolidate: incrementale — solo gli episodi nuovi", async () => {
  const db = openBrain();
  const provider = new FakeProvider([knowledgeJson([]), knowledgeJson([])]);
  await consolidate(db, provider, { sessionId: "sess-3", episodes: episodes([1, "a"], [2, "b"]) });
  const second = await consolidate(db, provider, {
    sessionId: "sess-3",
    episodes: episodes([1, "a"], [2, "b"], [3, "c"], [4, "d"]),
  });
  assert.equal(second.outcome, "ok");
  assert.equal(second.episodesProcessed, 2);
  assert.equal(second.watermarkFrom, 2);
  assert.equal(second.watermarkTo, 4);
  // il prompt del secondo pass contiene solo seq 3 e 4
  const user = provider.calls[1]![1]!.content;
  assert.match(user, /\[seq 3\]/);
  assert.match(user, /\[seq 4\]/);
  assert.ok(!user.includes("[seq 1]"), "gli episodi già elaborati non vengono ri-inviati");
  assert.equal(listMemories(db, { kind: "experience" }).length, 4);
  assert.equal(getSource(db, "sess-3")!.watermark, 4);
});

test("consolidate: fold su conoscenza esistente — supersede reversibile, contenuto intatto", async () => {
  const db = openBrain();
  const old = createMemory(db, {
    kind: "knowledge",
    content: "Vecchia conoscenza: il decode è lento.",
    tags: ["knowledge", "source:sess-4"],
    provenance: prov(),
  });
  const provider = new FakeProvider([
    knowledgeJson([
      {
        content: "Conoscenza aggiornata: il decode su NPU è veloce.",
        supersedes: old.id,
        evidence: [1],
      },
    ]),
  ]);
  const result = await consolidate(db, provider, {
    sessionId: "sess-4",
    episodes: episodes([1, "misura: 52 tok/s"]),
  });

  assert.equal(result.stats.folds, 1);
  const fold = result.folds[0]!;
  assert.equal(fold.superseded.id, old.id);
  assert.equal(fold.successor.id, result.knowledge[0]!.id);
  assert.equal(fold.edge.relation, "supersedes");
  assert.equal(fold.edge.status, "supported");

  // la vecchia memoria resta leggibile (mai delete fisico)
  const oldAfter = getMemory(db, old.id)!;
  assert.equal(oldAfter.lifecycle, "superseded");
  assert.equal(oldAfter.content, "Vecchia conoscenza: il decode è lento.");
  // la nuova è active
  assert.equal(getMemory(db, result.knowledge[0]!.id)!.lifecycle, "active");
  // watermark avanzato
  assert.equal(getSource(db, "sess-4")!.watermark, 1);
});

test("consolidate: output invalido → zero scritture, watermark invariato, run error", async () => {
  const db = openBrain();
  ensureSource(db, "sess-5");
  const provider = new FakeProvider([
    knowledgeJson([
      { content: "", evidence: [1] }, // content vuoto
      { content: "x", epistemic: "sicuro" }, // epistemic invalido
      { content: "y", supersedes: "m999" }, // memoria inesistente
      { content: "z", evidence: [99] }, // seq fuori batch
    ]),
  ]);
  await assert.rejects(
    consolidate(db, provider, { sessionId: "sess-5", episodes: episodes([1, "e1"]) }),
    (err: Error) => {
      assert.match(err.message, /output del modello non valido/);
      assert.match(err.message, /knowledge\[0\]\.content/);
      assert.match(err.message, /knowledge\[1\]\.epistemic/);
      assert.match(err.message, /knowledge\[2\]\.supersedes/);
      assert.match(err.message, /knowledge\[3\]\.evidence/);
      return true;
    },
  );
  assert.equal(listMemories(db).length, 0, "zero memorie scritture");
  assert.equal(getSource(db, "sess-5")!.watermark, 0, "watermark invariato");
  assert.equal(listRuns(db)[0]!.outcome, "error");
});

test("consolidate: supersede self (new:N) → ROLLBACK completo e ripresa pulita", async () => {
  const db = openBrain();
  // Prima risposta: la conoscenza 0 supersede se stessa → supersede() throw dentro
  // la transazione → ROLLBACK → nessuna scrittura, watermark invariato.
  const bad = knowledgeJson([
    { content: "conoscenza self-referente", supersedes: "new:0", evidence: [1] },
  ]);
  const good = knowledgeJson([
    { content: "conoscenza corretta", evidence: [1] },
  ]);
  const provider = new FakeProvider([bad, good]);

  await assert.rejects(
    consolidate(db, provider, { sessionId: "sess-6", episodes: episodes([1, "e1"]) }),
    /non può supersedere se stessa/,
  );
  // stato dopo il fallimento: DB intatto, run error, watermark 0
  assert.equal(listMemories(db).length, 0);
  assert.equal(getSource(db, "sess-6")!.watermark, 0);
  assert.equal(listRuns(db)[0]!.outcome, "error");

  // Ripresa: stesso input, risposta corretta → tutto viene scritto una volta sola.
  const retry = await consolidate(db, provider, {
    sessionId: "sess-6",
    episodes: episodes([1, "e1"]),
  });
  assert.equal(retry.outcome, "ok");
  assert.equal(retry.stats.experiences, 1);
  assert.equal(retry.stats.knowledge, 1);
  assert.equal(listMemories(db).length, 2, "nessuna scrittura duplicata dal primo tentativo");
  assert.equal(getSource(db, "sess-6")!.watermark, 1);
  assert.equal(listRuns(db).length, 2);
  // il primo run (fallito) resta tracciato come error; il retry è ok
  assert.equal(getRun(db, "r1")!.outcome, "error");
  assert.equal(getRun(db, "r2")!.outcome, "ok");
});

test("consolidate: errore del provider → rethrow, run error, watermark invariato", async () => {
  const db = openBrain();
  const provider = new FakeProvider([new Error("timeout NPU")]);
  await assert.rejects(
    consolidate(db, provider, { sessionId: "sess-7", episodes: episodes([1, "e1"]) }),
    /timeout NPU/,
  );
  assert.equal(listMemories(db).length, 0);
  assert.equal(getSource(db, "sess-7")!.watermark, 0);
  assert.equal(listRuns(db)[0]!.outcome, "error");
});

test("consolidate: due fonti indipendenti non si contaminano", async () => {
  const db = openBrain();
  const provider = new FakeProvider([knowledgeJson([]), knowledgeJson([])]);
  await consolidate(db, provider, { sessionId: "srcA", episodes: episodes([1, "a1"]) });
  await consolidate(db, provider, { sessionId: "srcB", episodes: episodes([1, "b1"]) });

  const sources = listSources(db);
  assert.deepEqual(sources.map((s) => s.sessionId).sort(), ["srcA", "srcB"]);
  assert.equal(getSource(db, "srcA")!.watermark, 1);
  assert.equal(getSource(db, "srcB")!.watermark, 1);
  // ogni fonte ha le proprie esperienze (id univoci, non riutilizzati)
  const exps = listMemories(db, { kind: "experience" });
  assert.equal(exps.length, 2);
  assert.equal(new Set(exps.map((e) => e.id)).size, 2);
  // il contesto di consolidamento di srcB non include conoscenze di srcA
  const userB = provider.calls[1]![1]!.content;
  assert.match(userB, /Fonte \(sessionId\): srcB/);
  assert.ok(!userB.includes("source:srcA"), "nessuna contaminazione tra fonti");
});

test("consolidate: input invalido → errore senza chiamata modello", async () => {
  const db = openBrain();
  const provider = new FakeProvider([knowledgeJson([])]);
  await assert.rejects(
    consolidate(db, provider, { sessionId: "sess-8", episodes: [] }),
    /input non valido/,
  );
  await assert.rejects(
    consolidate(db, provider, {
      sessionId: "sess-8",
      episodes: episodes([1, "a"], [1, "b"]), // seq duplicato
    }),
    /seq: duplicato/,
  );
  await assert.rejects(
    consolidate(db, provider, {
      sessionId: "sess-8",
      episodes: [{ seq: 1.5, content: "x" }],
    }),
    /intero positivo/,
  );
  await assert.rejects(
    consolidate(db, provider, {
      sessionId: "sess-8",
      episodes: [{ seq: 1, content: "  " }],
    }),
    /content: mancante o vuoto/,
  );
  await assert.rejects(
    consolidate(db, provider, { sessionId: " ", episodes: episodes([1, "a"]) }),
    /sessionId obbligatorio/,
  );
  assert.equal(provider.calls.length, 0);
  assert.equal(listRuns(db).length, 0);
  assert.equal(listSources(db).length, 0, "input invalido → nessuna sorgente creata");
});

test("consolidate: episodi fuori ordine → processati in ordine di seq", async () => {
  const db = openBrain();
  const provider = new FakeProvider([knowledgeJson([])]);
  const result = await consolidate(db, provider, {
    sessionId: "sess-9",
    episodes: episodes([3, "c"], [1, "a"], [2, "b"]),
  });
  assert.equal(result.outcome, "ok");
  assert.equal(result.watermarkTo, 3);
  const user = provider.calls[0]![1]!.content;
  const order = [...user.matchAll(/\[seq (\d+)\]/gu)].map((m) => Number(m[1]));
  assert.deepEqual(order, [1, 2, 3]);
});

test("consolidate: ensureSource idempotente e kind estendibile", () => {
  const db = openBrain();
  const s1 = ensureSource(db, "sess-x");
  const s2 = ensureSource(db, "sess-x");
  assert.equal(s1.id, s2.id);
  assert.equal(s1.kind, "session");
  assert.equal(s1.watermark, 0);
  ensureSource(db, "doc-1", "document");
  assert.equal(getSource(db, "doc-1")!.kind, "document");
  assert.equal(listSources(db).length, 2);
});

test("consolidate: supersede su memoria non active → errore di validazione", async () => {
  const db = openBrain();
  const old = createMemory(db, {
    kind: "knowledge",
    content: "vecchia",
    tags: ["knowledge", "source:sess-10"],
    provenance: prov(),
  });
  // la porta a superseded tramite un fold manuale
  const successor = createMemory(db, { kind: "knowledge", content: "nuova", provenance: prov() });
  supersede(db, old.id, successor.id, prov());

  const provider = new FakeProvider([
    knowledgeJson([{ content: "terza", supersedes: old.id, evidence: [1] }]),
  ]);
  await assert.rejects(
    consolidate(db, provider, { sessionId: "sess-10", episodes: episodes([1, "e"]) }),
    /non è active/,
  );
  assert.equal(listMemories(db).length, 2, "zero scritture aggiuntive");
});