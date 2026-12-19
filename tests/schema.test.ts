import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  allocateId,
  migrate,
  openBrain,
  MIGRATIONS,
  SCHEMA_VERSION,
} from "../src/core/schema.ts";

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

function columnNames(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.map((r) => r.name);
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
  const cols = columnNames(db, "memories");
  assert.ok(cols.includes("epistemic"), "colonna epistemic presente (v2)");
  assert.ok(cols.includes("lifecycle"), "colonna lifecycle presente (v2)");
  assert.ok(!cols.includes("status"), "colonna status rimossa in v2");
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

test("default v2: epistemic=observed, lifecycle=active", () => {
  const db = openBrain();
  const id = allocateId(db, "m");
  db.prepare(
    `INSERT INTO memories (id, kind, content, provenance, created_at, updated_at)
     VALUES (?, 'experience', 'x', '{}', 0, 0)`,
  ).run(id);
  const row = db
    .prepare(`SELECT epistemic, lifecycle FROM memories WHERE id = ?`)
    .get(id) as { epistemic: string; lifecycle: string };
  assert.equal(row.epistemic, "observed");
  assert.equal(row.lifecycle, "active");
});

test("migrazione v1→v2 mappa gli stati storici sui due assi ortogonali", () => {
  // Ricostruisce un DB v1 (schema storico) con tutti e cinque gli stati,
  // poi aplica migrate() e verifica il mapping. Il caso chiave: `refuted`
  // resta `active` — smentita ≠ disattivazione.
  const db = new DatabaseSync(":memory:");
  MIGRATIONS[0]!.up(db);
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', '1')`).run();
  const ins = db.prepare(
    `INSERT INTO memories (id, kind, status, content, provenance, created_at, updated_at)
     VALUES (?, 'knowledge', ?, 'x', '{}', 0, 0)`,
  );
  ins.run("m1", "candidate");
  ins.run("m2", "confirmed");
  ins.run("m3", "refuted");
  ins.run("m4", "superseded");
  ins.run("m5", "merged");

  const result = migrate(db);
  assert.equal(result, 2);
  assert.equal(schemaVersion(db), 2);

  const rows = db
    .prepare(`SELECT id, epistemic, lifecycle FROM memories ORDER BY id`)
    .all() as { id: string; epistemic: string; lifecycle: string }[];
  // Le righe node:sqlite hanno prototype null: spread in oggetti plain per deepStrictEqual.
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  assert.deepEqual(byId.get("m1"), { id: "m1", epistemic: "hypothesis", lifecycle: "active" });
  assert.deepEqual(byId.get("m2"), { id: "m2", epistemic: "verified", lifecycle: "active" });
  assert.deepEqual(byId.get("m3"), { id: "m3", epistemic: "refuted", lifecycle: "active" });
  assert.deepEqual(byId.get("m4"), { id: "m4", epistemic: "hypothesis", lifecycle: "superseded" });
  assert.deepEqual(byId.get("m5"), { id: "m5", epistemic: "hypothesis", lifecycle: "merged" });

  assert.ok(!columnNames(db, "memories").includes("status"), "colonna status rimossa");
  db.close();
});

test("i trigger FTS5 tengono l'indice allineato al contenuto", () => {
  const db = openBrain();
  const id = allocateId(db, "m");
  const now = Date.now();
  db.prepare(
    `INSERT INTO memories (id, kind, content, provenance, created_at, updated_at)
     VALUES (?, 'knowledge', ?, '{}', ?, ?)`,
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
    `INSERT INTO memories (id, kind, content, provenance, created_at, updated_at)
     VALUES (?, 'knowledge', 'una memoria di prova', '{}', ?, ?)`,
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

test("vincoli CHECK su kind, epistemic e lifecycle", () => {
  const db = openBrain();
  const now = Date.now();
  const ins = db.prepare(
    `INSERT INTO memories (id, kind, epistemic, lifecycle, content, provenance, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'x', '{}', ?, ?)`,
  );
  const id = allocateId(db, "m");
  assert.throws(() => ins.run(id, "tipo-errato", "observed", "active", now, now), /CHECK/i);
  const id2 = allocateId(db, "m");
  assert.throws(
    () => ins.run(id2, "knowledge", "stato-errato", "active", now, now),
    /CHECK/i,
  );
  const id3 = allocateId(db, "m");
  assert.throws(
    () => ins.run(id3, "knowledge", "observed", "stato-errato", now, now),
    /CHECK/i,
  );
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