/**
 * Test di protocollo (spec §7, caso 4): un agente esterno a OpenCode usa
 * Brain Archive attraverso la CLI — capture, reflect, search, get, link,
 * verify — senza modificare il core. Stessa superficie che un wrapper MCP
 * o uno script di terze parti consumerebbero (output --json includo).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { runCli } from "../src/cli.ts";
import { FakeProvider } from "./helpers.ts";

const reflectJson = JSON.stringify({
  memories: [
    { kind: "knowledge", content: "Il firmware usa il canale I2C a 400kHz" },
    { kind: "outcome", content: "Il bus I2C è stato validato sui test di slave" },
  ],
  edges: [{ from: "new:0", to: "new:1", relation: "validato-da" }],
  aliases: [],
});

function makeHarness() {
  const db = openBrain();
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
  const provider = new FakeProvider([reflectJson]);
  const run = (argv: string[]) =>
    runCli(argv, {
      db,
      io,
      provider,
      readStdin: async () => "user: valida il bus I2C\nassistant: fast mode 400kHz ok",
    });
  const lastOut = () => out.at(-1) ?? "";
  const lastErr = () => err.at(-1) ?? "";
  const allOut = () => out.join("\n");
  return { db, out, run, lastOut, lastErr, allOut };
}

test("protocollo 4: agente esterno via CLI — capture → reflect → search → get → link → verify", async () => {
  const { run, out, lastOut, lastErr, allOut } = makeHarness();

  // 1. capture: il contenuto documentale diventa materiale per la riflessione.
  assert.equal(
    await run([
      "capture", "--session", "sX", "--tool", "read", "--kind", "file",
      "--ref", "docs/i2c.md", "--content", "Datasheet: I2C fast mode 400kHz",
    ]),
    0,
  );
  assert.match(lastOut(), /^ac1/, "capture restituisce l'id del contenuto acquisito");

  // 2. reflect: dal transcript nascono memorie e un arco proposed.
  assert.equal(
    await run(["reflect", "--session", "sX", "--transcript", "-", "--mode", "manual"]),
    0,
  );
  assert.match(allOut(), /2 memorie, 1 archi/);

  // 3. search (--json): la superficie machine-readable di un agente esterno.
  assert.equal(await run(["search", "I2C", "--json"]), 0);
  const searchJson = JSON.parse(lastOut()) as {
    seeds: Array<{ memory: { id: string } }>;
    expanded: Array<{ id: string }>;
  };
  assert.ok(searchJson.seeds.length >= 2, "entrambe le memorie riflessaee sono recuperabili");
  const [first, second] = searchJson.seeds.map((s) => s.memory.id);

  // 4. get: la memoria completa (stato epistemico, provenienza, archi).
  const mark = out.length;
  assert.equal(await run(["get", first!]), 0);
  const getOut = out.slice(mark).join("\n");
  assert.match(getOut, new RegExp(`\\[${first}`));
  assert.match(getOut, /provenance:/);

  // 5. link: un arco proposto tra due memorie esistenti.
  assert.equal(await run(["link", first!, second!, "correlata"]), 0);
  assert.match(lastOut(), /\[proposed\]/);

  // 6. verify: la promozione epistemica è una scrittura tracciata con prove.
  assert.equal(await run(["verify", first!, "confirm", "sessione:sX#msg:1"]), 0);
  assert.match(lastOut(), /→ epistemic verified/);
});

test("protocollo 4b: gli errori d'uso della CLI sono espliciti (exit 2)", async () => {
  const { run, lastErr } = makeHarness();
  assert.equal(await run(["verify", "m1", "maybe", "x"]), 2);
  assert.match(lastErr(), /confirm\|refute\|update/);
  assert.equal(await run(["verify", "m1", "confirm"]), 2);
  assert.match(lastErr(), /sourceRef/);
  assert.equal(await run(["capture", "--tool", "read", "--kind", "file", "--ref", "x", "--content", "y"]), 2);
  assert.match(lastErr(), /--session/);
  assert.equal(await run(["capture", "--session", "s", "--tool", "read", "--kind", "pdf", "--ref", "x", "--content", "y"]), 2);
  assert.match(lastErr(), /file\|skill\|url\|text/);
});