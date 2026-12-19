import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import { addAlias, findMemoryByAlias, listAliases } from "../src/core/aliases.ts";
import { prov } from "./helpers.ts";

function mk(db: BrainDb, content: string) {
  return createMemory(db, { kind: "knowledge", content, provenance: prov() });
}

test("addAlias + listAliases", () => {
  const db = openBrain();
  const m = mk(db, "il kernel di billion-context");
  const a1 = addAlias(db, "Billion-Context", m.id);
  const a2 = addAlias(db,  " acp-kernel ", m.id);
  assert.equal(a1.memoryId, m.id);
  assert.equal(a2.text, "acp-kernel", "testo trimmato");
  assert.deepEqual(
    listAliases(db, m.id).map((a) => a.text),
    ["Billion-Context", "acp-kernel"],
  );
  assert.deepEqual(listAliases(db, "mX"), []);
});

test("addAlias: testo vuoto → errore; FK sulla memoria", () => {
  const db = openBrain();
  const m = mk(db, "x");
  assert.throws(() => addAlias(db, "   ", m.id), /testo vuoto/);
  assert.throws(() => addAlias(db, "y", "mX"), /FOREIGN KEY/i);
});

test("findMemoryByAlias: match esatto case-insensitive e con trim", () => {
  const db = openBrain();
  const m = mk(db, "memoria");
  addAlias(db, "Billion-Context", m.id);
  assert.equal(findMemoryByAlias(db, "billion-context")!.id, m.id);
  assert.equal(findMemoryByAlias(db, "  BILLION-CONTEXT  ")!.id, m.id);
  assert.equal(findMemoryByAlias(db, "inesistente"), null);
  assert.equal(findMemoryByAlias(db, "   "), null);
});

test("findMemoryByAlias: più alias collidenti vince il più vecchio", () => {
  const db = openBrain();
  const m1 = mk(db, "prima");
  const m2 = mk(db, "dopo");
  addAlias(db, "SameName", m1.id);
  addAlias(db, "SameName", m2.id);
  assert.equal(findMemoryByAlias(db, "samename")!.id, m1.id);
});

test("alias indicizzati FTS5: seed di retrieval senza accenti", () => {
  const db = openBrain();
  const m = mk(db, "contenuto neutro");
  addAlias(db, "Soprannome — perché no", m.id);
  const hits = db
    .prepare(
      `SELECT a.memory_id FROM aliases_fts f
       JOIN aliases a ON a.rowid = f.rowid
       WHERE aliases_fts MATCH ?`,
    )
    .all("soprannome perche");
  assert.equal(hits.length, 1);
  assert.equal((hits[0] as { memory_id: string }).memory_id, m.id);
});