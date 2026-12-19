/**
 * brain-archive — schema e migrazioni SQLite.
 *
 * Contratto adottato dal kernel di billion-context (vedi docs/spike-kernel-reuse.md):
 * - id mai riutilizzati (contatore monotono per prefisso, `allocateId`)
 * - fold = mark inattivo + arco `supersedes`, mai cancellazione fisica
 * - provenienza su ogni scrittura (JSON `{sessionId, sourceRefs[], mode, provider, runId, capturedAt}`)
 *
 * Modello a due assi ortogonali (precisazione dell'operatore, 2026-12-19):
 * - `epistemic` — QUANTO è affidabile una conoscenza:
 *   observed | inferred | hypothesis | verified | disputed | refuted
 * - `lifecycle` — COSA è successo alla memoria: active | superseded | merged
 *   Una memoria può essere `refuted` e restare `active`: un tentativo fallito è
 *   un'esperienza verificata e utile da conservare. Smentita ≠ disattivazione.
 *
 * Storage: single-file SQLite via `node:sqlite` (zero dipendenze runtime), FTS5
 * per i seed di retrieval. I tag (`project`, `repo`, `domain`, `tags`) sono filtri,
 * non confini: nessuna partizione fisica per progetto/dominio.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type BrainDb = DatabaseSync;

/** Versione massima conosciuta dello schema (ultima migrazione applicata). */
export const SCHEMA_VERSION = 7;

interface Migration {
  version: number;
  up: (db: DatabaseSync) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(`
        CREATE TABLE memories (
          id          TEXT PRIMARY KEY,            -- mN, mai riutilizzato
          kind        TEXT NOT NULL CHECK (kind IN
                      ('experience','knowledge','outcome','error','procedure','preference')),
          status      TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN
                      ('candidate','confirmed','refuted','superseded','merged')),
          content     TEXT NOT NULL,
          project     TEXT,                        -- tag: nome progetto (filtro, non confine)
          repo        TEXT,                        -- tag: repository
          domain      TEXT,                        -- estensibile: eventuale partizione futura
          tags        TEXT NOT NULL DEFAULT '[]',  -- JSON array di tag liberi
          provenance  TEXT NOT NULL,               -- JSON {sessionId, sourceRefs[], mode, provider, runId, capturedAt}
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL
        );

        CREATE TABLE edges (
          id          TEXT PRIMARY KEY,            -- eN, mai riutilizzato
          from_id     TEXT NOT NULL REFERENCES memories(id),
          to_id       TEXT NOT NULL REFERENCES memories(id),
          relation    TEXT NOT NULL,               -- etichetta libera; vocabolario suggerito in docs/plan.md
          status      TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN
                      ('proposed','supported','rejected','retracted')),
          provenance  TEXT NOT NULL,               -- JSON, stessa forma di memories.provenance
          created_at  INTEGER NOT NULL,
          UNIQUE (from_id, to_id, relation)
        );

        CREATE TABLE aliases (
          id          TEXT PRIMARY KEY,            -- aN
          text        TEXT NOT NULL,               -- nome, concetto, soprannome
          memory_id   TEXT NOT NULL REFERENCES memories(id),
          created_at  INTEGER NOT NULL
        );

        CREATE TABLE verifications (
          id          TEXT PRIMARY KEY,            -- vN
          memory_id   TEXT NOT NULL REFERENCES memories(id),
          verdict     TEXT NOT NULL CHECK (verdict IN ('confirm','refute','update')),
          source_refs TEXT NOT NULL,               -- JSON array di ref evento (sessione + messaggi)
          run_id      TEXT,                        -- run che l'ha prodotta, se da pass automatico
          created_at  INTEGER NOT NULL
        );

        CREATE TABLE sources (
          id                TEXT PRIMARY KEY,      -- sN
          session_id        TEXT NOT NULL UNIQUE,
          kind              TEXT NOT NULL,         -- 'session' (estendibile)
          watermark         INTEGER NOT NULL DEFAULT 0,  -- ultimo ref/seq elaborato
          last_processed_at INTEGER
        );

        CREATE TABLE runs (
          id          TEXT PRIMARY KEY,            -- rN
          mode        TEXT NOT NULL CHECK (mode IN ('auto','manual')),
          provider    TEXT NOT NULL,               -- 'host' | nome provider configurato
          model       TEXT,
          started_at  INTEGER NOT NULL,
          ended_at    INTEGER,
          outcome     TEXT CHECK (outcome IN ('ok','error','partial')),
          stats       TEXT                         -- JSON {memoriesCreated, edgesProposed, ...}
        );

        CREATE INDEX idx_memories_status  ON memories(status);
        CREATE INDEX idx_memories_project ON memories(project);
        CREATE INDEX idx_edges_from       ON edges(from_id);
        CREATE INDEX idx_edges_to         ON edges(to_id);
        CREATE INDEX idx_aliases_memory   ON aliases(memory_id);
        CREATE INDEX idx_verifications_memory ON verifications(memory_id);

        -- FTS5 (external content): seed di retrieval su contenuto e alias.
        -- remove_diacritics 2: il folding degli accenti aiuta testo italiano.
        CREATE VIRTUAL TABLE memories_fts USING fts5(
          content, content='memories', content_rowid='rowid',
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE VIRTUAL TABLE aliases_fts USING fts5(
          text, content='aliases', content_rowid='rowid',
          tokenize='unicode61 remove_diacritics 2'
        );

        CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
        CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content)
            VALUES ('delete', old.rowid, old.content);
        END;
        CREATE TRIGGER memories_au AFTER UPDATE OF content ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content)
            VALUES ('delete', old.rowid, old.content);
          INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
        END;

        CREATE TRIGGER aliases_ai AFTER INSERT ON aliases BEGIN
          INSERT INTO aliases_fts(rowid, text) VALUES (new.rowid, new.text);
        END;
        CREATE TRIGGER aliases_ad AFTER DELETE ON aliases BEGIN
          INSERT INTO aliases_fts(aliases_fts, rowid, text)
            VALUES ('delete', old.rowid, old.text);
        END;
        CREATE TRIGGER aliases_au AFTER UPDATE OF text ON aliases BEGIN
          INSERT INTO aliases_fts(aliases_fts, rowid, text)
            VALUES ('delete', old.rowid, old.text);
          INSERT INTO aliases_fts(rowid, text) VALUES (new.rowid, new.text);
        END;
      `);
    },
  },
  {
    version: 2,
    up: (db) => {
      // Separa stato epistemico e ciclo di vita (due assi ortogonali).
      // Mapping dagli stati storici v1: le smentite RESTANO active — il ciclo di
      // vita descrive cosa è successo alla memoria, non quanto è affidabile il
      // suo contenuto.
      db.exec(`
        ALTER TABLE memories ADD COLUMN epistemic TEXT NOT NULL DEFAULT 'observed'
          CHECK (epistemic IN ('observed','inferred','hypothesis','verified','disputed','refuted'));
        ALTER TABLE memories ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active'
          CHECK (lifecycle IN ('active','superseded','merged'));

        UPDATE memories SET
          epistemic = CASE status
            WHEN 'candidate' THEN 'hypothesis'
            WHEN 'confirmed' THEN 'verified'
            WHEN 'refuted'   THEN 'refuted'
            ELSE 'hypothesis'
          END,
          lifecycle = CASE status
            WHEN 'superseded' THEN 'superseded'
            WHEN 'merged'     THEN 'merged'
            ELSE 'active'
          END;

        DROP INDEX idx_memories_status;
        ALTER TABLE memories DROP COLUMN status;

        CREATE INDEX idx_memories_epistemic ON memories(epistemic);
        CREATE INDEX idx_memories_lifecycle ON memories(lifecycle);
      `);
    },
  },
  {
    version: 3,
    up: (db) => {
      // Alias molti-a-molti (revisione dell'operatore, 2026-12-19 — D10):
      // lo stesso testo può identificare numerose conoscenze/esperienze
      // ("Qwen4", "Loom") e tutte le associazioni devono essere conservate.
      // Unico vincolo: la coppia (alias, memoria) non si duplica.
      // Dedup difensivo delle coppie già esistenti (case-insensitive): si
      // conserva la riga più vecchia. Il DELETE innescata il trigger FTS,
      // quindi l'indice aliases_fts resta allineato.
      db.exec(`
        DELETE FROM aliases
        WHERE rowid NOT IN (
          SELECT MIN(rowid) FROM aliases GROUP BY lower(text), memory_id
        );
        CREATE UNIQUE INDEX idx_aliases_text_memory ON aliases(lower(text), memory_id);
      `);
    },
  },
  {
    version: 4,
    up: (db) => {
      // Acquisizione selettiva dei contenuti dei tool (D16) + checkpoint di
      // riflessione persistito per sessione (D17).
      //
      // `acquired_content`: estratti documentali (file letti, skill, pagine)
      // catturati dagli hook dei tool — mai l'output completo indiscriminato.
      // Dedup per (sessione, hash del contenuto): lo stesso file riletto nella
      // stessa sessione conta una volta sola (`times_captured`). `status`
      // distingue letto (`read`) da applicato (`applied`, su edit/write sulla
      // stessa fonte); la verifica epistemica resta nel lifecycle delle
      // memorie (assi `epistemic`), non qui.
      //
      // `reflect_checkpoints`: progresso della riflessione incrementale per
      // sessione — messaggi significativi già riflessi e ultimo seq di
      // `acquired_content` assimilato. Sopravvive ai riavvii del plugin;
      // avanza solo dentro la transazione di scrittura di `reflect()` (mai
      // prima del completamento effettivo).
      db.exec(`
        CREATE TABLE acquired_content (
          id             TEXT PRIMARY KEY,        -- acN, mai riutilizzato
          session_id     TEXT NOT NULL,
          message_id     TEXT,                    -- messaggio di origine (se noto)
          tool_call_id   TEXT,                    -- Tool.CallID della chiamata
          tool_name      TEXT NOT NULL,
          source_kind    TEXT NOT NULL CHECK (source_kind IN ('file','skill','url','text')),
          source_ref     TEXT NOT NULL,           -- path / id skill / URL
          location       TEXT,                    -- posizione (es. "offset-limit")
          content        TEXT NOT NULL,           -- estratto, con limite di dimensione
          content_hash   TEXT NOT NULL,           -- sha256 dell'estratto (dedup)
          status         TEXT NOT NULL DEFAULT 'read' CHECK (status IN ('read','applied')),
          times_captured INTEGER NOT NULL DEFAULT 1,
          created_at     INTEGER NOT NULL,
          updated_at     INTEGER NOT NULL,
          UNIQUE (session_id, content_hash)
        );

        CREATE INDEX idx_acquired_session ON acquired_content(session_id);
        CREATE INDEX idx_acquired_hash    ON acquired_content(content_hash);

        CREATE TABLE reflect_checkpoints (
          session_id      TEXT PRIMARY KEY,
          processed_count INTEGER NOT NULL DEFAULT 0,  -- messaggi significativi già riflessi
          acquisition_seq INTEGER NOT NULL DEFAULT 0,  -- ultimo seq acquired_content assimilato
          last_reflected_at INTEGER,
          updated_at      INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 5,
    up: (db) => {
      // Provenienza multipla degli estratti acquisiti (fix critico 3): lo
      // stesso estratto consultato da più file/repo/sessioni non deve perdere
      // alcuna provenienza. Il contenuto è deduplicato GLOBALE per hash; ogni
      // fonte (file/URL/skill + posizione + sessione + tool + data) ha la sua
      // riga in `acquired_source` (relazione molti-a-molti).
      //
      // `assimilated_at`: assimilazione per singolo.source della riga fonte,
      // impostata dentro la transazione di scrittura di `reflect()` — la
      // riflessione incrementale diventa precisa e resistente ai riavvii
      // (rollback → non assimilata → riprocessata al retry).
      //
      // `applied_at`: un tool edit/write ha operato quella fonte nella
      // sessione (stato "applicata" per-sessione, non globale).
      db.exec(`
        CREATE TABLE acquired_source (
          id             TEXT PRIMARY KEY,        -- asN, mai riutilizzato
          acquisition_id TEXT NOT NULL REFERENCES acquired_content(id),
          session_id     TEXT NOT NULL,
          tool_name      TEXT NOT NULL,
          message_id     TEXT,                    -- messaggio di origine (se noto)
          tool_call_id   TEXT,                    -- Tool.CallID della chiamata
          source_kind    TEXT NOT NULL CHECK (source_kind IN ('file','skill','url','text')),
          source_ref     TEXT NOT NULL,           -- path / id skill / URL
          location       TEXT,                    -- posizione (es. "L10-40")
          captured_at    INTEGER NOT NULL,
          applied_at     INTEGER,
          assimilated_at INTEGER
        );

        CREATE UNIQUE INDEX idx_acqsrc_uniq
          ON acquired_source(acquisition_id, session_id, source_ref, IFNULL(location, ''));
        CREATE INDEX idx_acqsrc_session ON acquired_source(session_id);
        CREATE INDEX idx_acqsrc_acq     ON acquired_source(acquisition_id);
      `);

      // Backfill: una riga fonte per ogni contenuto esistente (la provenienza
      // di quella cattura). I duplicati cross-sessione convergono sulla riga
      // più vecchia (keeper): le fonti puntano a lui, poi le righe ridondanti
      // vengono cancellate e `times_captured` sommato. L'assimilazione
      // pre-v5 è approssimata dal watermark per sessione: righe con
      // seq ≤ reflect_checkpoints.acquisition_seq sono già assimilate.
      const contents = db
        .prepare(`SELECT * FROM acquired_content ORDER BY rowid ASC`)
        .all() as Array<Record<string, unknown>>;
      const checkpoints = new Map<string, number>();
      const cps = db
        .prepare(`SELECT session_id, acquisition_seq FROM reflect_checkpoints`)
        .all() as Array<{ session_id: string; acquisition_seq: number }>;
      for (const c of cps) checkpoints.set(String(c.session_id), Number(c.acquisition_seq));

      const keeperByHash = new Map<string, string>();
      const insertSource = db.prepare(`
        INSERT INTO acquired_source (id, acquisition_id, session_id, tool_name, message_id, tool_call_id,
          source_kind, source_ref, location, captured_at, applied_at, assimilated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of contents) {
        const id = String(row["id"]);
        const hash = String(row["content_hash"]);
        const sessionId = String(row["session_id"]);
        if (!keeperByHash.has(hash)) keeperByHash.set(hash, id);
        const keeper = keeperByHash.get(hash)!;
        const seq = Number.isFinite(Number(id.slice(2))) ? Number(id.slice(2)) : 0;
        const watermark = checkpoints.get(sessionId) ?? -1;
        insertSource.run(
          allocateId(db, "as"),
          keeper,
          sessionId,
          String(row["tool_name"]),
          row["message_id"] == null ? null : String(row["message_id"]),
          row["tool_call_id"] == null ? null : String(row["tool_call_id"]),
          String(row["source_kind"]),
          String(row["source_ref"]),
          row["location"] == null ? null : String(row["location"]),
          Number(row["created_at"]),
          row["status"] === "applied" ? Number(row["updated_at"]) : null,
          seq <= watermark ? Number(row["created_at"]) : null,
        );
      }

      db.exec(`
        UPDATE acquired_content SET times_captured = (
          SELECT SUM(x.times_captured) FROM acquired_content x
          WHERE x.content_hash = acquired_content.content_hash
        ) WHERE rowid IN (SELECT MIN(rowid) FROM acquired_content GROUP BY content_hash);

        DELETE FROM acquired_content
        WHERE rowid NOT IN (SELECT MIN(rowid) FROM acquired_content GROUP BY content_hash);

        DROP INDEX idx_acquired_hash;
        CREATE UNIQUE INDEX idx_acquired_hash ON acquired_content(content_hash);
      `);
    },
  },
  {
    version: 6,
    up: (db) => {
      // Classificazione dell'uso dei contenuti acquisiti (criticità 5, D22):
      // durante la riflessione il modello identifica quando un contenuto
      // documentale è stato consultato / usato concretamente / applicato in
      // un'implementazione / verificato con prova osservabile, e le prove che
      // giustificano la classificazione (citazioni dal transcript) vengono
      // conservate: «applicata ma non testata» non diventa «verificata».
      //
      // È evidenza GREZZA, non stato epistemico: il lifecycle delle memorie
      // resta l'unica via di promozione epistemica (D2/D6). Una riga per
      // classificazione proposta dal modello, validata prima della scrittura
      // (D12) e tracciata al run di riflessione che l'ha prodotta.
      db.exec(`
        CREATE TABLE acquired_usage (
          id             TEXT PRIMARY KEY,        -- auN, mai riutilizzato
          acquisition_id TEXT NOT NULL REFERENCES acquired_content(id),
          classification TEXT NOT NULL CHECK (classification IN ('consulted','used','applied','verified')),
          evidence       TEXT NOT NULL,           -- JSON array di citazioni dal transcript
          run_id         TEXT,                    -- run di riflessione che ha prodotto la classificazione
          session_id     TEXT NOT NULL,
          created_at     INTEGER NOT NULL
        );

        CREATE INDEX idx_acqusage_acq     ON acquired_usage(acquisition_id);
        CREATE INDEX idx_acqusage_session ON acquired_usage(session_id);
      `);
    },
  },
  {
    version: 7,
    up: (db) => {
      // Avanzamento per singola parte degli estratti acquisiti (fix D23):
      // un estratto oversize è spezzato in parti numerate che `planBatches`
      // può distribuire su più batch; la riga fonte si marca assimilata SOLO
      // quando tutte le sue parti sono state presentate E consolidate in batch
      // committati. PK (sessione, estratto, parte) = identificatore stabile;
      // INSERT OR IGNORE = idempotenza (ri-eseguire un batch non duplica).
      db.exec(`
        CREATE TABLE acquired_part_progress (
          session_id     TEXT NOT NULL,
          acquisition_id TEXT NOT NULL REFERENCES acquired_content(id),
          part           INTEGER NOT NULL,
          parts_total    INTEGER NOT NULL,
          assimilated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, acquisition_id, part)
        );

        CREATE INDEX idx_acpp_session ON acquired_part_progress(session_id, acquisition_id);
      `);
    },
  },
];

/**
 * Applica le migrazioni non ancora eseguite, una per transazione, registrando la
 * versione in `meta.schema_version`. Idempotente: rieseguito su DB aggiornato non
 * fa nulla. Ritorna la versione risultante.
 */
export function migrate(db: BrainDb): number {
  db.exec(`CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  const row = db
    .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
    .get() as { value: string } | undefined;
  const current = row ? Number(row.value) : 0;
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.exec("BEGIN");
    try {
      m.up(db);
      db
        .prepare(
          `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(String(m.version));
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return SCHEMA_VERSION;
}

/**
 * Apre (e migra) il DB del brain. `":memory:"` per test; percorso file per uso
 * reale (WAL attivo sui file).
 */
export function openBrain(path: string = ":memory:"): BrainDb {
  // `DatabaseSync` non crea le directory: se il padre manca fallisce con
  // ERR_SQLITE_ERROR "unable to open database file" (es. `~/.brain/brain.db`
  // al primo avvio del plugin o della CLI). Lo creiamo qui.
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  if (path !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL");
  }
  migrate(db);
  return db;
}

/**
 * Alloca un id monotono del dato prefisso (`m`, `e`, `a`, `v`, `s`, `r`).
 * Gli id non vengono mai riutilizzati: il contatore sola avanzare e le righe non
 * si cancellano fisicamente (contratto fold-once).
 */
export function allocateId(db: BrainDb, prefix: string): string {
  const row = db
    .prepare(
      `INSERT INTO meta (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
       RETURNING value`,
    )
    .get(`seq:${prefix}`) as { value: string };
  return `${prefix}${row.value}`;
}