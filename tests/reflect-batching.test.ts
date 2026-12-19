import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain, type BrainDb } from "../src/core/schema.ts";
import { reflect, getReflectCheckpoint } from "../src/core/reflect.ts";
import { captureContent, listPartProgress, listPendingAcquisitions } from "../src/core/acquisition.ts";
import { listRuns } from "../src/core/runs.ts";
import { listMemories } from "../src/core/memories.ts";
import {
  planBatches,
  splitAcquisitions,
  ACQ_ITEM_MAX_CHARS,
  ACQ_RENDER_OVERHEAD_CHARS,
  ACQ_TOTAL_MAX_CHARS,
  type AcqItemForBatch,
} from "../src/core/doctrine.ts";
import { FakeProvider } from "./helpers.ts";

const TRANSCRIPT = "user: sistemiamo la cosa\nassistant: fatto";

const reflectJson = (content: string) =>
  JSON.stringify({ memories: [{ kind: "knowledge", content }], edges: [], aliases: [] });

/** Cattura un estratto di esattamente `chars` caratteri nella sessione sA. */
function captureExcerpt(db: BrainDb, n: number, chars: number): string {
  const prefix = `estratto ${n} `;
  const content = prefix + "x".repeat(chars - prefix.length);
  const res = captureContent(db, {
    sessionId: "sA",
    toolName: "read",
    sourceKind: "file",
    sourceRef: `docs/f${n}.md`,
    content,
  });
  return res.id;
}

function presentedIds(prompts: readonly string[]): Set<number> {
  const ids = new Set<number>();
  for (const p of prompts) {
    for (const m of p.matchAll(/\[ac(\d+)(?:\.p\d+)? \|/g)) ids.add(Number(m[1]!));
  }
  return ids;
}

function userContents(provider: FakeProvider): string[] {
  return provider.calls.map((msgs) => msgs.find((m) => m.role === "user")?.content ?? "");
}

// ——— Unità: split e batching ———

test("splitAcquisitions: intero resta intatto; oversized → parti consecutive senza troncature", () => {
  const small: AcqItemForBatch = {
    id: "ac3", seq: 3, toolName: "read", sourceKind: "file", sourceRef: "a.md",
    location: null, status: "read", content: "corto".repeat(10),
  };
  const bigContent = "y".repeat(ACQ_ITEM_MAX_CHARS * 2 + 500);
  const big: AcqItemForBatch = { ...small, id: "ac4", seq: 4, content: bigContent };
  const out = splitAcquisitions([small, big]);
  assert.equal(out.length, 4); // 1 intero + 3 parti (8500 → 4000+4000+500)
  assert.deepEqual(out[0], { ...small, baseId: "ac3", part: 1, parts: 1 });
  const parts = out.slice(1);
  assert.deepEqual(parts.map((p) => p.id), ["ac4.p1", "ac4.p2", "ac4.p3"]);
  assert.ok(parts.every((p) => p.baseId === "ac4" && p.parts === 3));
  assert.equal(parts.map((p) => p.content.length).reduce((a, b) => a + b, 0), bigContent.length);
  assert.equal(parts.map((p) => p.content).join(""), bigContent, "le parti ricompongono l'originale");
  assert.ok(parts.every((p) => p.content.length <= ACQ_ITEM_MAX_CHARS));
});

test("planBatches: 20 estratti × 3000 char → 3 batch (7/7/6), ordine e budget rispettati", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    id: `ac${i + 1}`, seq: i + 1, toolName: "read", sourceKind: "file", sourceRef: `f${i}.md`,
    location: null, status: "read", content: "z".repeat(3000), part: 1, parts: 1, baseId: `ac${i + 1}`,
  }));
  const batches = planBatches(items);
  assert.deepEqual(batches.map((b) => b.length), [7, 7, 6]);
  assert.deepEqual(batches.flat().map((x) => x.id), items.map((x) => x.id), "ordine preservato");
  for (const b of batches) {
    const cost = b.reduce((s, x) => s + x.content.length + ACQ_RENDER_OVERHEAD_CHARS, 0);
    assert.ok(cost <= ACQ_TOTAL_MAX_CHARS, `batch entro budget (${cost} ≤ ${ACQ_TOTAL_MAX_CHARS})`);
  }
});

test("planBatches: lista vuota → nessun batch", () => {
  assert.deepEqual(planBatches([]), []);
});

// ——— End-to-end: reflect a batch ———

test("reflect: 20 estratti × 3000 char tutti presentati su 3 batch; checkpoint finale corretto", async () => {
  const db = openBrain();
  Array.from({ length: 20 }, (_, i) => captureExcerpt(db, i + 1, 3000));
  const provider = new FakeProvider([
    reflectJson("memoria batch 1"),
    reflectJson("memoria batch 2"),
    reflectJson("memoria batch 3"),
  ]);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: TRANSCRIPT,
    acquisitions: true,
    checkpointProcessedCount: 2,
  });
  assert.equal(provider.calls.length, 3);
  assert.equal(result.batches, 3);
  assert.equal(result.acquisitionsProcessed, 20);
  assert.equal(result.runIds.length, 3);
  assert.equal(result.runId, result.runIds[2]);

  const prompts = userContents(provider);
  for (const p of prompts) {
    assert.ok(!p.includes("omessi per budget"), "nessun estratto omesso per budget");
  }
  const presented = presentedIds(prompts);
  assert.equal(presented.size, 20, "tutti e 20 gli estratti sono stati presentati");
  for (let i = 1; i <= 20; i += 1) {
    assert.ok(prompts.some((p) => p.includes(`docs/f${i}.md`)), `fonte f${i} presentata`);
  }
  // Anti-duplicazione intra-pass: i batch successivi vedono le memorie precedenti.
  assert.ok(prompts[1]!.includes("memoria batch 1"));
  assert.ok(prompts[2]!.includes("memoria batch 1") && prompts[2]!.includes("memoria batch 2"));

  const cp = getReflectCheckpoint(db, "sA");
  assert.equal(cp.acquisitionSeq, 20, "checkpoint = max seq dell'ultimo batch");
  assert.equal(cp.processedCount, 2, "processed_count avanza con l'ultimo batch");
  const runs = listRuns(db);
  assert.equal(runs.length, 3);
  assert.ok(runs.every((r) => r.outcome === "ok"));
  assert.equal(listMemories(db).length, 3);
});

test("reflect: errore al batch 2 → batch 1 committato; retry riparte dal batch 2 senza perdere né duplicare", async () => {
  const db = openBrain();
  Array.from({ length: 20 }, (_, i) => captureExcerpt(db, i + 1, 3000));
  const p1 = new FakeProvider([reflectJson("memoria batch 1"), new Error("provider ko")]);
  await assert.rejects(
    () => reflect(db, p1, { sessionId: "sA", transcript: TRANSCRIPT, acquisitions: true, checkpointProcessedCount: 2 }),
    /provider ko/,
  );
  // Batch 1 (7 estratti) committato; checkpoint al suo max seq; processed_count invariato.
  assert.equal(listMemories(db).length, 1);
  const cpMid = getReflectCheckpoint(db, "sA");
  assert.equal(cpMid.acquisitionSeq, 7);
  assert.equal(cpMid.processedCount, 0);
  // listRuns: dal più recente → [run2 error, run1 ok].
  assert.deepEqual(listRuns(db).map((r) => r.outcome), ["error", "ok"]);

  // Retry (prossimo idle o riavvio del plugin): parte dal primo batch non completato.
  const p2 = new FakeProvider([reflectJson("memoria batch 2"), reflectJson("memoria batch 3")]);
  const result = await reflect(db, p2, {
    sessionId: "sA",
    transcript: TRANSCRIPT,
    acquisitions: true,
    checkpointProcessedCount: 2,
  });
  assert.equal(p2.calls.length, 2);
  assert.equal(result.acquisitionsProcessed, 13, "i 13 estratti dei batch 2-3");
  const presented = presentedIds(userContents(p2));
  for (let i = 1; i <= 7; i += 1) assert.ok(!presented.has(i), `ac${i} già assimilato, non ripresentato`);
  for (let i = 8; i <= 20; i += 1) assert.ok(presented.has(i), `ac${i} ripresentato`);

  const cp = getReflectCheckpoint(db, "sA");
  assert.equal(cp.acquisitionSeq, 20);
  assert.equal(cp.processedCount, 2);
  assert.equal(listMemories(db).length, 3);
  const contents = listMemories(db).map((m) => m.content);
  assert.equal(new Set(contents).size, 3, "nessuna memoria duplicata");
  // listRuns: dal più recente → [r4 ok, r3 ok, r2 error, r1 ok].
  assert.deepEqual(listRuns(db).map((r) => r.outcome), ["ok", "ok", "error", "ok"]);
});

test("reflect: provider ko al primo batch → nessuna scrittura; retry processa tutto", async () => {
  const db = openBrain();
  Array.from({ length: 3 }, (_, i) => captureExcerpt(db, i + 1, 500));
  const p1 = new FakeProvider([new Error("ko")]);
  await assert.rejects(
    () => reflect(db, p1, { sessionId: "sA", transcript: TRANSCRIPT, acquisitions: true, checkpointProcessedCount: 1 }),
    /ko/,
  );
  assert.equal(listMemories(db).length, 0);
  const cp = getReflectCheckpoint(db, "sA");
  assert.equal(cp.acquisitionSeq, 0);
  assert.equal(cp.processedCount, 0);

  const p2 = new FakeProvider([reflectJson("memoria unica")]);
  const result = await reflect(db, p2, {
    sessionId: "sA",
    transcript: TRANSCRIPT,
    acquisitions: true,
    checkpointProcessedCount: 1,
  });
  assert.equal(result.acquisitionsProcessed, 3);
  assert.equal(result.batches, 1);
  assert.equal(listMemories(db).length, 1);
  assert.equal(getReflectCheckpoint(db, "sA").acquisitionSeq, 3);
});

test("reflect: estratto oversized → parti numerate, coda presente, un solo batch", async () => {
  const db = openBrain();
  const tail = "CODA-DEL-DOCUMENTO";
  const content = "y".repeat(10_000 - tail.length) + tail;
  captureContent(db, {
    sessionId: "sA",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "big.md",
    content,
  });
  const provider = new FakeProvider([reflectJson("memoria")]);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: TRANSCRIPT,
    acquisitions: true,
  });
  assert.equal(provider.calls.length, 1);
  assert.equal(result.batches, 1);
  assert.equal(result.acquisitionsProcessed, 1, "le parti contano come un solo estratto");
  const prompt = userContents(provider)[0]!;
  assert.ok(prompt.includes("[parte 1/3]"));
  assert.ok(prompt.includes("[parte 2/3]"));
  assert.ok(prompt.includes("[parte 3/3]"));
  assert.ok(prompt.includes(tail), "la coda dell'estratto è presentata (nessuna troncatura silenziosa)");
  assert.ok(!prompt.includes("[troncato]"));
});

test("reflect: nessun pending → singola chiamata senza sezione acquisiti", async () => {
  const db = openBrain();
  const provider = new FakeProvider([reflectJson("solo transcript")]);
  const result = await reflect(db, provider, {
    sessionId: "sA",
    transcript: TRANSCRIPT,
    acquisitions: true,
    checkpointProcessedCount: 1,
  });
  assert.equal(provider.calls.length, 1);
  assert.equal(result.batches, 1);
  assert.equal(result.acquisitionsProcessed, 0);
  assert.ok(!userContents(provider)[0]!.includes("Contenuti acquisiti"));
});

test("reflect: documento multipart su più batch con errore a metà → ripresa per parte senza perdite né duplicati (D23)", async () => {
  const db = openBrain();
  // Documento da 50.000 caratteri → 13 parti (12×4000 + 2000) → 3 batch (5/5/3).
  captureContent(db, {
    sessionId: "sA",
    toolName: "read",
    sourceKind: "file",
    sourceRef: "big-doc.md",
    content: "y".repeat(50_000),
  });

  // Pass 1: batch 1 (parti 1-5) ok, batch 2 fallisce.
  const p1 = new FakeProvider([reflectJson("memoria batch 1"), new Error("provider ko")]);
  await assert.rejects(
    () => reflect(db, p1, { sessionId: "sA", transcript: TRANSCRIPT, acquisitions: true }),
    /provider ko/,
  );
  // Batch 1 committato: 5 parti su 13 con avanzamento; la fonte NON è
  // assimilata (incompleta): le parti 6-13 tornano in pending alla ripresa.
  assert.deepEqual(listPartProgress(db, "sA").map((r) => r.part), [1, 2, 3, 4, 5]);
  assert.equal(listPendingAcquisitions(db, "sA").length, 1, "fonte ancora pending");
  assert.equal(listMemories(db).length, 1);

  // "Riavvio": nuovo provider sullo stesso db (tutto lo stato è persistito).
  // La ripresa presenta solo le parti incomplete (6-13) su 2 batch; il terzo
  // batch completa il documento.
  const p2 = new FakeProvider([reflectJson("memoria resume 1"), reflectJson("memoria resume 2")]);
  const result = await reflect(db, p2, {
    sessionId: "sA",
    transcript: TRANSCRIPT,
    acquisitions: true,
  });
  assert.equal(p2.calls.length, 2);
  const parts2 = new Set<number>();
  for (const p of userContents(p2)) {
    for (const m of p.matchAll(/\[parte (\d+)\/13\]/g)) {
      const part = Number(m[1]!);
      assert.ok(part >= 6, `parte ${part} già completata: non ripresentata`);
      parts2.add(part);
    }
  }
  assert.deepEqual(
    [...parts2].sort((a, b) => a - b),
    [6, 7, 8, 9, 10, 11, 12, 13],
    "parti 6-13 presentate esattamente una volta",
  );

  // Tutte e 13 le parti consolidate: fonte assimilata, nulla perso, nulla duplicato.
  assert.equal(listPartProgress(db, "sA").length, 13);
  assert.deepEqual(listPendingAcquisitions(db, "sA"), [], "fonte completamente assimilata");
  assert.equal(result.acquisitionsProcessed, 1, "le parti contano come un solo estratto");
  const contents = listMemories(db).map((m) => m.content);
  assert.equal(contents.length, 3, "1 memoria del pass 1 + 2 della ripresa");
  assert.equal(new Set(contents).size, 3, "nessuna memoria duplicata");
});