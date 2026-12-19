import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import {
  acquisitionSeq,
  captureContent,
  hashContent,
  listAcquisitions,
  listPendingAcquisitions,
  markApplied,
} from "../src/core/acquisition.ts";

const baseInput = {
  sessionId: "sA",
  toolName: "read",
  sourceKind: "file" as const,
  sourceRef: "src/core/graph.ts",
  content: "function traverse(...) { ... }",
};

test("captureContent: inserisce con provenienza completa e id allocato", () => {
  const db = openBrain();
  const res = captureContent(db, {
    ...baseInput,
    messageId: "msg-1",
    toolCallId: "call-1",
    location: "10-40",
  });
  assert.equal(res.duplicate, false);
  assert.match(res.id, /^ac\d+$/);

  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1);
  const a = rows[0]!;
  assert.equal(a.id, res.id);
  assert.equal(a.sessionId, "sA");
  assert.equal(a.messageId, "msg-1");
  assert.equal(a.toolCallId, "call-1");
  assert.equal(a.toolName, "read");
  assert.equal(a.sourceKind, "file");
  assert.equal(a.sourceRef, "src/core/graph.ts");
  assert.equal(a.location, "10-40");
  assert.equal(a.content, baseInput.content);
  assert.equal(a.status, "read");
  assert.equal(a.timesCaptured, 1);
  assert.ok(a.createdAt > 0);
  assert.equal(a.seq, acquisitionSeq(res.id));
});

test("captureContent: dedup per (sessione, hash) → times_captured, un solo row", () => {
  const db = openBrain();
  const first = captureContent(db, baseInput);
  const dup = captureContent(db, baseInput);
  assert.equal(dup.id, first.id);
  assert.equal(dup.duplicate, true);
  assert.equal(listAcquisitions(db, "sA").length, 1);
  assert.equal(listAcquisitions(db, "sA")[0]!.timesCaptured, 2);

  // Stesso contenuto, sessione diversa → riga separata (il dedup è per sessione).
  const other = captureContent(db, { ...baseInput, sessionId: "sB" });
  assert.notEqual(other.id, first.id);
  assert.equal(other.duplicate, false);
  assert.equal(listAcquisitions(db, "sB").length, 1);

  // Stessa sessione, contenuto diverso → riga separata.
  const changed = captureContent(db, { ...baseInput, content: "altro contenuto" });
  assert.notEqual(changed.id, first.id);
  assert.equal(listAcquisitions(db, "sA").length, 2);
});

test("hashContent: sha256 troncato a 32 hex, stabile", () => {
  const h = hashContent("ciao");
  assert.equal(h, hashContent("ciao"));
  assert.match(h, /^[0-9a-f]{32}$/);
  assert.notEqual(h, hashContent("ciao "));
});

test("captureContent: validazione esplicita, mai default silenziosi", () => {
  const db = openBrain();
  assert.throws(() => captureContent(db, { ...baseInput, sessionId: "  " }), /sessionId obbligatorio/);
  assert.throws(() => captureContent(db, { ...baseInput, toolName: "" }), /toolName obbligatorio/);
  assert.throws(() => captureContent(db, { ...baseInput, sourceRef: "" }), /sourceRef obbligatorio/);
  assert.throws(() => captureContent(db, { ...baseInput, content: "" }), /content vuoto/);
  assert.throws(() => captureContent(db, { ...baseInput, content: "   " }), /content vuoto/);
  // sourceKind non atteso: la CHECK del DB rifiuta (nessuna conversione silenziosa).
  assert.throws(
    () => captureContent(db, { ...baseInput, sourceKind: "urlx" as never }),
    /CHECK|constraint/i,
  );
});

test("markApplied: marca le fonti read della sessione sulla stessa sourceRef", () => {
  const db = openBrain();
  captureContent(db, baseInput);
  captureContent(db, { ...baseInput, sourceRef: "docs/x.md", content: "contenuto di docs/x.md" });
  captureContent(db, { ...baseInput, sessionId: "sB", sourceRef: "docs/x.md", content: "anch'esso x.md" });

  assert.equal(markApplied(db, "sA", "docs/x.md"), 1);
  const rowsA = listAcquisitions(db, "sA");
  assert.deepEqual(
    rowsA.map((r) => [r.sourceRef, r.status]),
    [
      ["src/core/graph.ts", "read"],
      ["docs/x.md", "applied"],
    ],
  );
  // Altra sessione intatta.
  assert.equal(listAcquisitions(db, "sB")[0]!.status, "read");
  // Nessuna corrispondenza / input vuoti → 0, nessun errore.
  assert.equal(markApplied(db, "sA", "docs/missing.md"), 0);
  assert.equal(markApplied(db, "", "docs/x.md"), 0);
  // Rieseguire su righe già applied non cambia nulla.
  assert.equal(markApplied(db, "sA", "docs/x.md"), 0);
});

test("listPendingAcquisitions: watermark per seq, filtrato per sessione", () => {
  const db = openBrain();
  const a = captureContent(db, baseInput);
  const b = captureContent(db, { ...baseInput, content: "secondo" });
  captureContent(db, { ...baseInput, sessionId: "sB", content: "terzo" });

  assert.deepEqual(listPendingAcquisitions(db, "sA").map((x) => x.id), [a.id, b.id]);
  assert.deepEqual(
    listPendingAcquisitions(db, "sA", acquisitionSeq(a.id)).map((x) => x.id),
    [b.id],
    "solo seq > watermark",
  );
  assert.deepEqual(listPendingAcquisitions(db, "sA", 999), [], "tutto assimilato");
  assert.deepEqual(listPendingAcquisitions(db, "sC"), [], "sessione senza acquisizioni");
});

test("acquisitionSeq: suffisso numerico di acN", () => {
  assert.equal(acquisitionSeq("ac7"), 7);
  assert.equal(acquisitionSeq("ac123"), 123);
  assert.equal(acquisitionSeq("malformato"), 0);
});