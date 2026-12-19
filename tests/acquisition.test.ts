import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, SCHEMA_VERSION, migrate, openBrain } from "../src/core/schema.ts";
import {
  acquisitionSeq,
  assimilateCompleteSources,
  captureContent,
  hashContent,
  listAcquisitions,
  listAcquisitionSources,
  listAssimilatedParts,
  listPartProgress,
  listPendingAcquisitions,
  markApplied,
  markSourcesAssimilated,
  recordPartProgress,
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

  // La provenienza della cattura vive in `acquired_source`.
  const sources = listAcquisitionSources(db, res.id);
  assert.equal(sources.length, 1);
  const s = sources[0]!;
  assert.equal(s.acquisitionId, res.id);
  assert.equal(s.sessionId, "sA");
  assert.equal(s.toolName, "read");
  assert.equal(s.sourceKind, "file");
  assert.equal(s.sourceRef, "src/core/graph.ts");
  assert.equal(s.location, "10-40");
  assert.equal(s.messageId, "msg-1");
  assert.equal(s.toolCallId, "call-1");
  assert.equal(s.appliedAt, null);
  assert.equal(s.assimilatedAt, null);
});

test("captureContent: dedup GLOBALE per hash — contenuto unico, provenienza multipla", () => {
  const db = openBrain();
  const first = captureContent(db, baseInput);

  // Rilettura nella stessa sessione (stessa fonte+posizione): stesso contenuto,
  // nessuna nuova riga fonte, `times_captured` sale.
  const dup = captureContent(db, baseInput);
  assert.equal(dup.id, first.id);
  assert.equal(dup.duplicate, true);
  assert.equal(listAcquisitionSources(db, first.id).length, 1);
  assert.equal(listAcquisitions(db, "sA")[0]!.timesCaptured, 2);

  // Stesso contenuto in un'ALTRA sessione: stesso id/hash (dedup globale),
  // ma la provenienza di sB è conservata come seconda riga fonte: la
  // conoscenza resta riconducibile a tutte le fonti senza duplicare il testo.
  const other = captureContent(db, { ...baseInput, sessionId: "sB" });
  assert.equal(other.id, first.id);
  assert.equal(other.duplicate, true);
  assert.equal(listAcquisitions(db, "sB").length, 1);
  assert.equal(listAcquisitions(db, "sB")[0]!.id, first.id);
  const sources = listAcquisitionSources(db, first.id);
  assert.equal(sources.length, 2);
  assert.deepEqual(
    sources.map((s) => s.sessionId).sort(),
    ["sA", "sB"],
  );

  // Il contenuto resta UNICO in tabella (hash globale univoco).
  const count = db.prepare(`SELECT COUNT(*) AS n FROM acquired_content`).get() as { n: number };
  assert.equal(count.n, 1);

  // Contenuto diverso → riga separata.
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

test("markApplied: stato per-singola fonte della sessione (applied_at su acquired_source)", () => {
  const db = openBrain();
  captureContent(db, baseInput);
  captureContent(db, { ...baseInput, sourceRef: "docs/x.md", content: "contenuto di docs/x.md" });
  // Stessa conoscenza consultata anche da sB (dedup globale → stessa riga
  // contenuto, seconda riga fonte).
  captureContent(db, { ...baseInput, sessionId: "sB", sourceRef: "docs/x.md", content: "contenuto di docs/x.md" });

  assert.equal(markApplied(db, "sA", "docs/x.md"), 1);
  const rowsA = listAcquisitions(db, "sA");
  assert.deepEqual(
    rowsA.map((r) => [r.sourceRef, r.status]),
    [
      ["src/core/graph.ts", "read"],
      ["docs/x.md", "applied"],
    ],
  );
  // Altra sessione che ha consultato lo stesso contenuto: resta read finché
  // non applica a sua volta (stato per-sessione, non globale).
  assert.equal(listAcquisitions(db, "sB")[0]!.status, "read");
  // Nessuna corrispondenza / input vuoti → 0, nessun errore.
  assert.equal(markApplied(db, "sA", "docs/missing.md"), 0);
  assert.equal(markApplied(db, "", "docs/x.md"), 0);
  // Rieseguire su righe già applied non cambia nulla.
  assert.equal(markApplied(db, "sA", "docs/x.md"), 0);
});

test("listPendingAcquisitions: pending = fonti non assimilate della sessione", () => {
  const db = openBrain();
  const a = captureContent(db, baseInput);
  const b = captureContent(db, { ...baseInput, content: "secondo" });
  const c = captureContent(db, { ...baseInput, sessionId: "sB", content: "terzo" });

  assert.deepEqual(listPendingAcquisitions(db, "sA").map((x) => x.id), [a.id, b.id]);
  assert.deepEqual(listPendingAcquisitions(db, "sC"), [], "sessione senza acquisizioni");

  // Assimilate le fonti di sA per il primo contenuto → spariscono dal pending.
  assert.equal(markSourcesAssimilated(db, "sA", [a.id]), 1);
  assert.deepEqual(listPendingAcquisitions(db, "sA").map((x) => x.id), [b.id]);

  // Indipendenza cross-sessione: l'assimilazione di sA non tocca sB.
  assert.deepEqual(listPendingAcquisitions(db, "sB").map((x) => x.id), [c.id]);

  // `sources` porta solo le righe non assimilate della sessione interrogata.
  const pendingB = listPendingAcquisitions(db, "sA").find((x) => x.id === b.id)!;
  assert.equal(pendingB.sources.length, 1);
  assert.equal(pendingB.sources[0]!.sessionId, "sA");

  // limit / illimitato.
  assert.equal(listPendingAcquisitions(db, "sA", 1).length, 1);
  assert.equal(listPendingAcquisitions(db, "sA", 0).length, 1);
});

test("ri-cattura di una nuova posizione dopo l'assimilazione torna pending", () => {
  const db = openBrain();
  const a = captureContent(db, { ...baseInput, location: "10-40" });
  markSourcesAssimilated(db, "sA", [a.id]);
  assert.deepEqual(listPendingAcquisitions(db, "sA"), []);

  // Stesso file, posizione diversa → nuova riga fonte non assimilata →
  // il contenuto rientra nel pending della riflessione (con le sue fonti).
  captureContent(db, { ...baseInput, location: "80-120" });
  const pending = listPendingAcquisitions(db, "sA");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.id, a.id);
  assert.equal(pending[0]!.sources.length, 1);
  assert.equal(pending[0]!.sources[0]!.location, "80-120");
});

test("listAcquisitionSources: una riga per (sessione, fonte, posizione)", () => {
  const db = openBrain();
  const a = captureContent(db, baseInput);
  captureContent(db, { ...baseInput, sourceRef: "docs/other.ts" });
  captureContent(db, { ...baseInput, sessionId: "sB", sourceRef: "docs/x.md" });

  const sources = listAcquisitionSources(db, a.id);
  assert.equal(sources.length, 3);
  assert.deepEqual(
    sources.map((s) => [s.sessionId, s.sourceRef]).sort(),
    [
      ["sA", "docs/other.ts"],
      ["sA", "src/core/graph.ts"],
      ["sB", "docs/x.md"],
    ],
  );
  // Filtro per sessione e solo-non-assimilate.
  assert.equal(listAcquisitionSources(db, a.id, "sB").length, 1);
  assert.equal(listAcquisitionSources(db, a.id, undefined, true).length, 3);
  markSourcesAssimilated(db, "sA", [a.id]);
  assert.equal(listAcquisitionSources(db, a.id, undefined, true).length, 1);
});

test("acquisitionSeq: suffisso numerico di acN", () => {
  assert.equal(acquisitionSeq("ac7"), 7);
  assert.equal(acquisitionSeq("ac123"), 123);
  assert.equal(acquisitionSeq("malformato"), 0);
});

test("assimilateCompleteSources: marca solo a tutte le parti registrate (D23)", () => {
  const db = openBrain();
  captureContent(db, { ...baseInput, content: "z".repeat(9000) });
  const acq = listAcquisitions(db, "sA")[0]!;

  // Avanzamento parziale: la fonte NON si marca, resta pending.
  recordPartProgress(db, "sA", [
    { acquisitionId: acq.id, part: 1, partsTotal: 3 },
    { acquisitionId: acq.id, part: 2, partsTotal: 3 },
  ]);
  assert.equal(assimilateCompleteSources(db, "sA", [acq.id]), 0);
  assert.equal(listPendingAcquisitions(db, "sA").length, 1);

  // Idempotenza: ri-registrare una parte esistente non duplica.
  recordPartProgress(db, "sA", [{ acquisitionId: acq.id, part: 1, partsTotal: 3 }]);
  assert.equal(listPartProgress(db, "sA").length, 2);

  // Completo: la fonte si marca, il pending si svuota, le parti sono
  // elencate per il filtro di ripresentazione.
  recordPartProgress(db, "sA", [{ acquisitionId: acq.id, part: 3, partsTotal: 3 }]);
  assert.equal(assimilateCompleteSources(db, "sA", [acq.id]), 1);
  assert.deepEqual(listPendingAcquisitions(db, "sA"), []);
  const done = listAssimilatedParts(db, "sA");
  assert.equal(done.size, 3);
  assert.ok(done.has(`${acq.id}.p1`) && done.has(`${acq.id}.p2`) && done.has(`${acq.id}.p3`));

  // Estratto sconosciuto (nessuna riga di avanzamento): non marcato, nessun errore.
  assert.equal(assimilateCompleteSources(db, "sA", ["ac999"]), 0);
});

test("migrazione v4→v5: backfill fonti, merge per hash, assimilazione dal watermark", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const m of MIGRATIONS.filter((x) => x.version <= 4)) m.up(db);
  // `meta` è creata da migrate() stessa; i test di migrazione la antecipo
  // (stesso schema di schema.test.ts) per fissare la versione di partenza.
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', '4')`).run();

  const insert = db.prepare(
    `INSERT INTO acquired_content
       (id, session_id, message_id, tool_call_id, tool_name, source_kind, source_ref,
        location, content, content_hash, status, times_captured, created_at, updated_at)
     VALUES (?, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
  );
  // Stesso contenuto ("X") in due sessioni; "Y" applied in sA; checkpoint sA=1.
  insert.run("ac1", "sA", "read", "file", "f1.ts", "X", "hX", "read", 1, 100, 100);
  insert.run("ac2", "sB", "read", "file", "f2.ts", "X", "hX", "read", 2, 200, 200);
  insert.run("ac3", "sA", "read", "file", "f1.ts", "Y", "hY", "applied", 1, 300, 350);
  db.prepare(
    `INSERT INTO reflect_checkpoints (session_id, processed_count, acquisition_seq, last_reflected_at, updated_at)
     VALUES ('sA', 1, 1, 400, 400)`,
  ).run();

  assert.equal(migrate(db), SCHEMA_VERSION);

  // Merge: "X" unico (keeper ac1), times_captured sommati; ac2 cancellata.
  const contents = db
    .prepare(`SELECT id, times_captured FROM acquired_content ORDER BY id`)
    .all() as Array<{ id: string; times_captured: number }>;
  assert.deepEqual(
    contents.map((c) => [c.id, c.times_captured]),
    [
      ["ac1", 3],
      ["ac3", 1],
    ],
  );

  // Backfill: una riga fonte per ogni contenuto esistente, tutte puntano al
  // keeper; assimilazione approssimata dal watermark per sessione
  // (ac1: seq 1 ≤ 1 → assimilata; ac3: seq 3 > 1 → no; applied → applied_at).
  const sources = db
    .prepare(`SELECT * FROM acquired_source ORDER BY id`)
    .all() as Array<Record<string, unknown>>;
  assert.equal(sources.length, 3);
  assert.deepEqual(
    sources.map((s) => [
      s["acquisition_id"],
      s["session_id"],
      s["source_ref"],
      s["assimilated_at"],
      s["applied_at"],
    ]),
    [
      ["ac1", "sA", "f1.ts", 100, null],
      ["ac1", "sB", "f2.ts", null, null],
      ["ac3", "sA", "f1.ts", null, 350],
    ],
  );

  // Pending v5 coerenti col backfill: sA → solo ac3; sB → ac1.
  assert.deepEqual(listPendingAcquisitions(db, "sA").map((x) => x.id), ["ac3"]);
  assert.deepEqual(listPendingAcquisitions(db, "sB").map((x) => x.id), ["ac1"]);

  // Indice univoco globale su content_hash: il merge non si può ripetere.
  assert.throws(
    () => insert.run("ac4", "sC", "read", "file", "f3.ts", "X", "hX", "read", 1, 500, 500),
    /UNIQUE|constraint/i,
  );
});