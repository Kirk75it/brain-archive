import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

test("openBrain crea la directory padre mancante (primo avvio su path nuovo)", () => {
  const root = mkdtempSync(join(tmpdir(), "brain-mkdir-"));
  try {
    const path = join(root, "nested", "deep", "brain.db");
    const db = openBrain(path); // DatabaseSync da solo fallirebbe: ERR_SQLITE_ERROR
    assert.ok(existsSync(path), "il file DB è stato creato");
    assert.equal(schemaVersion(db), SCHEMA_VERSION);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
  assert.equal(result, SCHEMA_VERSION, "tutte le migrazioni applicate fino alla versione corrente");
  assert.equal(schemaVersion(db), SCHEMA_VERSION);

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

test("migrazione v3: dedup difensivo delle coppie alias e indice UNIQUE", () => {
  // Ricostruisce un DB allo stato v2 (pre-indice UNIQUE) con coppie alias
  // già duplicate e poi applica migrate(). Verifica: le coppie duplicate
  // (case-insensitive) collassano sulla riga più vecchia; le coppie con
  // memorie diverse sopravvivono (molti-a-molti); l'indice UNIQUE è attivo.
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) if (m.version <= 2) m.up(db);
  db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', '2')`).run();

  const insMem = db.prepare(
    `INSERT INTO memories (id, kind, epistemic, lifecycle, content, provenance, created_at, updated_at)
     VALUES (?, 'knowledge', 'observed', 'active', 'x', '{}', 0, 0)`,
  );
  insMem.run("m1");
  insMem.run("m2");
  const insAlias = db.prepare(
    `INSERT INTO aliases (id, text, memory_id, created_at) VALUES (?, ?, ?, ?)`,
  );
  insAlias.run("a1", "Qwen4", "m1", 100);   // più vecchia → sopravvive il dedup
  insAlias.run("a2", "qwen4", "m1", 200);   // coppia duplicata (case) → rimossa
  insAlias.run("a3", "QWEN4", "m1", 300);   // coppia duplicata (case) → rimossa
  insAlias.run("a4", "Qwen4", "m2", 400);   // memoria diversa → deve sopravvivere

  const result = migrate(db);
  assert.equal(result, SCHEMA_VERSION);

  const rows = db
    .prepare(`SELECT id, text, memory_id FROM aliases ORDER BY id`)
    .all() as { id: string; text: string; memory_id: string }[];
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { id: "a1", text: "Qwen4", memory_id: "m1" },
    { id: "a4", text: "Qwen4", memory_id: "m2" },
  ], "dedup conservando la riga più vecchia e le memorie diverse");

  // L'indice UNIQUE ora rifiuta coppie duplicate, anche via SQL diretto.
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO aliases (id, text, memory_id, created_at) VALUES ('a5', 'qwen4', 'm1', 500)`,
        )
        .run(),
    /UNIQUE/i,
  );
  // Stesso testo, memoria diversa: consentito (molti-a-molti).
  insMem.run("m3");
  assert.doesNotThrow(() =>
    db
      .prepare(
        `INSERT INTO aliases (id, text, memory_id, created_at) VALUES ('a6', 'qwen4', 'm3', 600)`,
      )
      .run(),
  );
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