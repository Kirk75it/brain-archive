import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrainDb } from "../src/core/schema.ts";
import { openBrain } from "../src/core/schema.ts";
import { createMemory } from "../src/core/memories.ts";
import { getSource } from "../src/core/consolidate.ts";
import { runCli } from "../src/cli.ts";
import { FakeProvider, prov } from "./helpers.ts";

interface CliResult {
  code: number;
  out: string;
  err: string;
}

async function cli(args: string[], db?: BrainDb, provider?: FakeProvider | null): Promise<CliResult> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCli(args, {
    db,
    // config vuota esplicita: i test non leggono MAI la config reale dell'utente
    config: provider ? undefined : ({} as never),
    ...(provider ? { provider } : {}),
    io: {
      out: (s) => outLines.push(s),
      err: (s) => errLines.push(s),
    },
  });
  return { code, out: outLines.join("\n"), err: errLines.join("\n") };
}

function tmpFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "brain-cli-"));
  const p = join(dir, name);
  writeFileSync(p, content, "utf8");
  return p;
}

function seededDb(): BrainDb {
  const db = openBrain();
  createMemory(db, {
    kind: "knowledge",
    content: "Loom su Strix Halo decodifica Qwen4-35B a 52 tok/s.",
    tags: ["loom"],
    provenance: prov(),
  });
  createMemory(db, {
    kind: "experience",
    content: "Primo benchmark fallito per OOM.",
    provenance: prov(),
  });
  return db;
}

test("help e uso", async () => {
  const db = openBrain();
  const help = await cli(["help"], db);
  assert.equal(help.code, 0);
  assert.match(help.out, /brain <command>/);
  assert.match(help.out, /reflect/);

  const none = await cli([], db);
  assert.equal(none.code, 2);

  const unknown = await cli(["fly", "--db", "x"], db);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /comando sconosciuto: fly/);
});

test("status: umano e --json", async () => {
  const db = seededDb();
  const human = await cli(["status"], db);
  assert.equal(human.code, 0);
  assert.match(human.out, /memorie: 2/);
  assert.match(human.out, /attive 2/);

  const json = await cli(["status", "--json"], db);
  assert.equal(json.code, 0);
  const stats = JSON.parse(json.out);
  assert.equal(stats.memories, 2);
  assert.equal(stats.activeMemories, 2);
  assert.equal(stats.runs, 0);
});

test("search: rendering umano e --json (hopOf serializzabile)", async () => {
  const db = seededDb();
  const human = await cli(["search", "loom", "strix"], db);
  assert.equal(human.code, 0);
  assert.match(human.out, /Sottografo per "loom strix"/);
  assert.match(human.out, /\[m1 \|/);

  const json = await cli(["search", "loom", "--json"], db);
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.seeds.length, 1);
  assert.equal(parsed.seeds[0].memory.id, "m1");
  assert.equal(typeof parsed.hopOf, "object");
  assert.ok(!Array.isArray(parsed.hopOf));

  const missing = await cli(["search"], db);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /query mancante/);
});

test("get: memoria completa e id inesistente", async () => {
  const db = seededDb();
  const ok = await cli(["get", "m1"], db);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /\[m1 \| knowledge, observed\]/);
  assert.match(ok.out, /52 tok\/s/);

  const json = await cli(["get", "m1", "--json"], db);
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.memory.id, "m1");
  assert.deepEqual(parsed.aliases, []);

  const missing = await cli(["get", "m99"], db);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /memoria inesistente: m99/);
});

test("link: crea un arco proposed; relation multi-parola", async () => {
  const db = seededDb();
  const res = await cli(["link", "m1", "m2", "caused", "by"], db);
  assert.equal(res.code, 0);
  assert.match(res.out, /m1 -caused by-> m2 \[proposed\]/);

  const json = await cli(["get", "m1", "--json"], db);
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.edges.length, 1);
  assert.equal(parsed.edges[0].relation, "caused by");
  assert.equal(parsed.edges[0].status, "proposed");

  const noRelation = await cli(["link", "m1", "m2"], db);
  assert.equal(noRelation.code, 2);
  const badMem = await cli(["link", "m1", "m99", "x"], db);
  assert.equal(badMem.code, 2);
  assert.match(badMem.err, /memoria inesistente: m99/);
});

test("reflect: transcript da file con provider finto", async () => {
  const db = openBrain();
  const transcript = tmpFile("t.txt", "utente: Loom va veloce\nassistente: confermato 52 tok/s");
  const provider = new FakeProvider([
    JSON.stringify({
      memories: [{ kind: "knowledge", content: "Loom NPU: 52 tok/s su Qwen4-35B." }],
      edges: [],
      aliases: [{ text: "Loom", memory: "new:0" }],
    }),
  ]);
  const res = await cli(
    ["reflect", "--session", "cli-sess", "--transcript", transcript],
    db,
    provider,
  );
  assert.equal(res.code, 0);
  assert.match(res.out, /run r1: 1 memorie, 0 archi, 1 alias/);

  const json = await cli(
    ["reflect", "--session", "cli-sess2", "--transcript", transcript, "--json"],
    db,
    new FakeProvider([
      JSON.stringify({
        memories: [{ kind: "outcome", content: "secondo run" }],
        edges: [],
        aliases: [],
      }),
    ]),
  );
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.stats.memoriesCreated, 1);
  assert.equal(parsed.runId, "r2");
});

test("reflect: transcript da stdin", async () => {
  const db = openBrain();
  const outLines: string[] = [];
  const code = await runCli(["reflect", "--session", "s", "--transcript", "-"], {
    db,
    config: {},
    provider: new FakeProvider([
      JSON.stringify({ memories: [{ kind: "experience", content: "da stdin" }], edges: [], aliases: [] }),
    ]),
    io: { out: (s) => outLines.push(s), err: () => {} },
    readStdin: async () => "test stdin",
  });
  assert.equal(code, 0);
  assert.match(outLines.join("\n"), /da stdin/);
});

test("reflect: errori d'uso e provider mancante", async () => {
  const db = openBrain();
  const transcript = tmpFile("t.txt", "trascript di prova");
  const noSession = await cli(["reflect", "--transcript", transcript], db);
  assert.equal(noSession.code, 2);
  assert.match(noSession.err, /--session obbligatorio/);

  const noTranscript = await cli(["reflect", "--session", "s"], db);
  assert.equal(noTranscript.code, 2);
  assert.match(noTranscript.err, /--transcript/);

  const badMode = await cli(
    ["reflect", "--session", "s", "--transcript", transcript, "--mode", "forza"],
    db,
    new FakeProvider(["{}"]),
  );
  assert.equal(badMode.code, 2);
  assert.match(badMode.err, /--mode deve essere auto\|manual/);

  // nessun provider né config → exit 1 con la guida (mai scrittura)
  const noProvider = await cli(["reflect", "--session", "s", "--transcript", transcript], db, null);
  assert.equal(noProvider.code, 1);
  assert.match(noProvider.err, /Nessun provider LLM disponibile/);
  assert.match(noProvider.err, /openai-compat/);

  // --provider host dalla CLI → guida esplicita
  const hostFlag = await cli(
    ["reflect", "--session", "s", "--transcript", transcript, "--provider", "host"],
    db,
    null,
  );
  assert.equal(hostFlag.code, 2);
  assert.match(hostFlag.err, /iniettabile solo dall'integrazione/);
});

test("consolidate: file episodi JSON e JSONL, poi noop", async () => {
  const db = openBrain();
  const jsonFile = tmpFile(
    "eps.json",
    JSON.stringify([
      { seq: 1, content: "episodio uno" },
      { seq: 2, content: "episodio due" },
    ]),
  );
  const provider = new FakeProvider([JSON.stringify({ knowledge: [] })]);
  const res = await cli(
    ["consolidate", "--session", "cli-c", "--episodes", jsonFile],
    db,
    provider,
  );
  assert.equal(res.code, 0);
  assert.match(res.out, /run r1: 2 esperienze, 0 conoscenze, 0 fold \(watermark 0 → 2\)/);
  assert.equal(getSource(db, "cli-c")!.watermark, 2);

  // riesecuzione con gli stessi episodi → noop
  const again = await cli(
    ["consolidate", "--session", "cli-c", "--episodes", jsonFile],
    db,
    provider,
  );
  assert.equal(again.code, 0);
  assert.match(again.out, /noop: nessun episodio nuovo/);
  assert.equal(provider.calls.length, 1, "noop → nessuna nuova chiamata al modello");

  // JSONL
  const jsonlFile = tmpFile("eps.jsonl", '{"seq":3,"content":"tre"}\n{"seq":4,"content":"quattro"}\n');
  const inc = await cli(
    ["consolidate", "--session", "cli-c", "--episodes", jsonlFile],
    db,
    new FakeProvider([JSON.stringify({ knowledge: [] })]),
  );
  assert.equal(inc.code, 0);
  assert.match(inc.out, /watermark 2 → 4/);
});

test("consolidate: errori d'uso", async () => {
  const db = openBrain();
  const noSession = await cli(["consolidate", "--episodes", "x"], db);
  assert.equal(noSession.code, 2);
  assert.match(noSession.err, /--session obbligatorio/);

  const noEpisodes = await cli(["consolidate", "--session", "s"], db);
  assert.equal(noEpisodes.code, 2);
  assert.match(noEpisodes.err, /--episodes/);

  const badFile = await cli(
    ["consolidate", "--session", "s", "--episodes", join(tmpdir(), "non-esiste.json")],
    db,
    new FakeProvider([JSON.stringify({ knowledge: [] })]),
  );
  assert.equal(badFile.code, 2);
  assert.match(badFile.err, /impossibile leggere il file episodi/);

  const notArray = await cli(
    ["consolidate", "--session", "s", "--episodes", tmpFile("o.json", '{"a":1}')],
    db,
    new FakeProvider([JSON.stringify({ knowledge: [] })]),
  );
  assert.equal(notArray.code, 2);
  assert.match(notArray.err, /atteso un array JSON/);
});

test("flag --db honoured quando deps.db assente", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-cli-db-"));
  const dbPath = join(dir, "test.db");
  // primo uso: crea il DB file e scrive una memoria via core
  const db1 = openBrain(dbPath);
  createMemory(db1, { kind: "knowledge", content: "persistita su file", provenance: prov() });
  db1.close();
  // CLI con --db: riapre lo stesso file
  const res = await cli(["search", "persistita", "--db", dbPath]);
  assert.equal(res.code, 0);
  assert.match(res.out, /\[m1 \|/);
});