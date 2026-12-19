import { test } from "node:test";
import assert from "node:assert/strict";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import {
  addAlias,
  findMemoryByAlias,
  listAliases,
  listAliasesByText,
  listMemoriesByAlias,
} from "../src/core/aliases.ts";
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

test("molti-a-molti: lo stesso alias può riferirsi a più memorie", () => {
  const db = openBrain();
  const m1 = mk(db, "esperienza con Qwen4 sul deploy");
  const m2 = mk(db, "conoscenza sull'architettura di Qwen4");
  const m3 = mk(db, "outcome di un test con Qwen4");
  addAlias(db, "Qwen4", m1.id);
  addAlias(db, "Qwen4", m2.id);
  addAlias(db, "Qwen4", m3.id);

  const all = listMemoriesByAlias(db, "Qwen4");
  assert.deepEqual(
    all.map((m) => m.id),
    [m1.id, m2.id, m3.id],
    "tutte le associazioni conservate, dalla più vecchia",
  );
  // match case-insensitive e con trim: stesso risultato
  assert.deepEqual(
    listMemoriesByAlias(db, "  qwen4  ").map((m) => m.id),
    [m1.id, m2.id, m3.id],
  );
  // nessuna memoria persa: l'alias resta collegato a tutte e tre
  assert.equal(listAliasesByText(db, "Qwen4").length, 3);
});

test("la coppia (alias, memoria) non si duplica: addAlias è idempotente", () => {
  const db = openBrain();
  const m = mk(db, "x");
  const a1 = addAlias(db, "Loom", m.id);
  const a2 = addAlias(db, "loom", m.id);     // minuscolo → stessa coppia
  const a3 = addAlias(db, "  LOOM  ", m.id); // trim + case → stessa coppia
  assert.equal(a1.id, a2.id, "stessa riga restituita");
  assert.equal(a1.id, a3.id);
  const count = db.prepare(`SELECT COUNT(*) AS c FROM aliases`).get() as { c: number };
  assert.equal(count.c, 1, "nessuna riga duplicata");
});

test("lo stesso testo su memorie diverse NON è duplicato (molti-a-molti legittimo)", () => {
  const db = openBrain();
  const m1 = mk(db, "prima");
  const m2 = mk(db, "dopo");
  const a1 = addAlias(db, "Loom", m1.id);
  const a2 = addAlias(db, "Loom", m2.id);
  assert.notEqual(a1.id, a2.id, "due righe distinte: memorie diverse");
  assert.equal(listMemoriesByAlias(db, "Loom").length, 2);
});

test("l'indice UNIQUE rifiuta coppie duplicate anche via SQL diretto", () => {
  const db = openBrain();
  const m = mk(db, "x");
  addAlias(db, "Loom", m.id);
  assert.throws(
    () =>
      db
        .prepare(`INSERT INTO aliases (id, text, memory_id, created_at) VALUES ('aX', 'loom', ?, 0)`)
        .run(m.id),
    /UNIQUE/i,
  );
  // stesso testo, memoria diversa: consentito (molti-a-molti)
  const m2 = mk(db, "y");
  assert.doesNotThrow(() =>
    db
      .prepare(`INSERT INTO aliases (id, text, memory_id, created_at) VALUES ('aY', 'LOOM', ?, 0)`)
      .run(m2.id),
  );
});

test("listMemoriesByAlias: testo vuoto o inesistente → []", () => {
  const db = openBrain();
  const m = mk(db, "x");
  addAlias(db, "Zeta", m.id);
  assert.deepEqual(listMemoriesByAlias(db, "   "), []);
  assert.deepEqual(listMemoriesByAlias(db, "inesistente"), []);
});

test("findMemoryByAlias (compat): prima memoria o null", () => {
  const db = openBrain();
  const m1 = mk(db, "prima");
  const m2 = mk(db, "dopo");
  addAlias(db, "SameName", m1.id);
  addAlias(db, "SameName", m2.id);
  assert.equal(findMemoryByAlias(db, "samename")!.id, m1.id, "vincе la più vecchia");
  assert.equal(findMemoryByAlias(db, "inesistente"), null);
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