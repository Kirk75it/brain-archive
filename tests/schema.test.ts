import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { allocateId, migrate, openBrain, SCHEMA_VERSION } from "../src/core/schema.ts";

function tableNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'`,
    )
    .all() as { name: string }[];
  return rows.map((r) => r.name).sort();
}

function schemaVersion(db: DatabaseSync): number {
  const row = db
    .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
    .get() as { value: string };
  return Number(row.value);
}

test("migrate crea tutte le tabelle e registra la versione", () => {
  const db = openBrain();
  const names = tableNames(db);
  for (const t of [
    "meta",
    "memories",
    "edges",
    "aliases",
    "verifications",
    "sources",
    "runs",
    "memories_fts",
    "aliases_fts",
  ]) {
    assert.ok(names.includes(t), `tabella mancante: ${t}`);
  }
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
});

test("migrate è idempotente", () => {
  const db = openBrain();
  migrate(db);
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
});

test("allocateId è monotono e per prefisso, senza riutilizzi", () => {
  const db = openBrain();
  assert.equal(allocateId(db, "m"), "m1");
  assert.equal(allocateId(db, "m"), "m2");
  assert.equal(allocateId(db, "e"), "e1");
  assert.equal(allocateId(db, "e"), "e2");
  assert.equal(allocateId(db, "m"), "m3");
});

test("i trigger FTS5 tengono l'indice allineato al contenuto", () => {
  const db = openBrain();
  const id = allocateId(db, "m");
  const now = Date.now();
  db.prepare(
    `INSERT INTO memories (id, kind, status, content, provenance, created_at, updated_at)
     VALUES (?, 'knowledge', 'candidate', ?, '{}', ?, ?)`,
  ).run(id, "the operator prefers dense plans", now, now);

  let hits = db
    .prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?`)
    .all("plans");
  assert.equal(hits.length, 1, "seed FTS trovato dopo INSERT");

  db.prepare(`UPDATE memories SET content = ?, updated_at = ? WHERE id = ?`).run(
    "the operator prefers terse diffs",
    now + 1,
    id,
  );
  hits = db
    .prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?`)
    .all("plans");
  assert.equal(hits.length, 0, "testo vecchio non più indicizzato dopo UPDATE");
  hits = db
    .prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?`)
    .all("diffs");
  assert.equal(hits.length, 1, "testo nuovo indicizzato dopo UPDATE");
});

test("gli alias sono indicizzati FTS5", () => {
  const db = openBrain();
  const now = Date.now();
  const memId = allocateId(db, "m");
  db.prepare(
    `INSERT INTO memories (id, kind, status, content, provenance, created_at, updated_at)
     VALUES (?, 'knowledge', 'candidate', 'una memoria di prova', '{}', ?, ?)`,
  ).run(memId, now, now);
  const aliasId = allocateId(db, "a");
  db.prepare(`INSERT INTO aliases (id, text, memory_id, created_at) VALUES (?, ?, ?, ?)`).run(
    aliasId,
    "Soprannome — perché no",
    memId,
    now,
  );
  const hits = db
    .prepare(
      `SELECT a.memory_id FROM aliases_fts f
       JOIN aliases a ON a.rowid = f.rowid
       WHERE aliases_fts MATCH ?`,
    )
    .all("soprannome perche");
  assert.equal(hits.length, 1, "alias trovato senza accenti su testo accentato (remove_diacritics)");
  assert.equal((hits[0] as { memory_id: string }).memory_id, memId);
});

test("le foreign keys sono applicate", () => {
  const db = openBrain();
  assert.throws(() => {
    db.prepare(
      `INSERT INTO edges (id, from_id, to_id, relation, status, provenance, created_at)
       VALUES ('e1', 'inesistente', 'inesistente2', 'relates', 'proposed', '{}', 0)`,
    ).run();
  }, /FOREIGN KEY/i);
});

test("vincoli CHECK su kind e status", () => {
  const db = openBrain();
  const now = Date.now();
  const ins = db.prepare(
    `INSERT INTO memories (id, kind, status, content, provenance, created_at, updated_at)
     VALUES (?, ?, ?, 'x', '{}', ?, ?)`,
  );
  const id = allocateId(db, "m");
  assert.throws(() => ins.run(id, "tipo-errato", "candidate", now, now), /CHECK/i);
  const id2 = allocateId(db, "m");
  assert.throws(() => ins.run(id2, "knowledge", "stato-errato", now, now), /CHECK/i);
});

test("WAL attivo su database file", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-test-"));
  try {
    const db = openBrain(join(dir, "brain.db"));
    const mode = db.prepare(`PRAGMA journal_mode`).get() as { journal_mode: string };
    assert.equal(mode.journal_mode, "wal");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});