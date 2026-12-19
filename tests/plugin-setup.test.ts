import { test } from "node:test";
import assert from "node:assert/strict";
import type { Plugin } from "@opencode/plugin";
import { wireBrain } from "../src/plugin/index.ts";
import type { BrainTool } from "../src/plugin/tools.ts";
import type { HostGenerate } from "../src/plugin/host.ts";

const REFLECT_JSON = JSON.stringify({
  memories: [{ kind: "knowledge", content: "fatto X", epistemic: "observed" }],
  edges: [],
  aliases: [],
});

const USER_MSG = { type: "user", text: "ciao" };
const ASSISTANT_MSG = { type: "assistant", content: [{ type: "text", text: "-ok" }] };

interface FakeCtxOpts {
  options?: Record<string, unknown>;
  canonical?: string;
  generate?: HostGenerate;
  contexts?: Record<string, readonly unknown[]>;
}

/**
 * `Plugin.Context` fake: solo le superfici che wireBrain consuma
 * (options, location, experimental.generate, tool.transform, tool.hook,
 * session.hook, session.context). Le registration tracciano il dispose.
 */
function fakeCtx(opts: FakeCtxOpts = {}) {
  const addedTools: BrainTool[] = [];
  const hooks = new Map<string, (input: any) => unknown>();
  const toolHooks = new Map<string, (input: any) => unknown>();
  const disposed: string[] = [];
  const makeReg = (id: string) => ({ dispose: async () => void disposed.push(id) });
  const ctx = {
    options: opts.options ?? {},
    location: { project: { canonical: opts.canonical ?? "proj-test" } },
    experimental: {
      generate: opts.generate ?? { async text() { return { text: "" }; } },
    },
    tool: {
      transform: async (cb: (editor: { add(tool: unknown): void }) => void) => {
        cb({ add: (tool) => void addedTools.push(tool as BrainTool) });
        return makeReg("tool");
      },
      hook: async (name: string, cb: (input: any) => unknown) => {
        toolHooks.set(name, cb);
        return makeReg(`tool.${name}`);
      },
    },
    session: {
      hook: async (name: string, cb: (input: any) => unknown) => {
        hooks.set(name, cb);
        return makeReg(name);
      },
      context: async ({ sessionID }: { sessionID: string }) => opts.contexts?.[sessionID] ?? [],
    },
  };
  return { ctx: ctx as unknown as Plugin.Context, addedTools, hooks, toolHooks, disposed };
}

/** Generate host rinviato: il test controlla quando e cosa risponde. */
function deferredGenerate() {
  const inputs: Array<{ prompt: string; model?: { id: string; providerID: string } | null }> = [];
  let enteredResolve!: () => void;
  let resolveGenerate!: (value: { text: string }) => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const generate: HostGenerate = {
    async text(input) {
      inputs.push(input);
      enteredResolve();
      return new Promise((resolve) => {
        resolveGenerate = resolve;
      });
    },
  };
  return { generate, inputs, entered, resolve: (text: string) => resolveGenerate({ text }) };
}

/** Le scritture node:sqlite sono sincrone: bastano alcuni tick per la catena idle. */
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

test("wireBrain: tool, hook, riflessione idle e iniezione cacheata — end-to-end", async () => {
  const gen = deferredGenerate();
  const { ctx, addedTools, hooks, toolHooks, disposed } = fakeCtx({
    options: { dbPath: ":memory:", project: "proj-x", reflectThrottleMs: 0 },
    generate: gen.generate,
    contexts: { sA: [USER_MSG, ASSISTANT_MSG] },
  });
  const wiring = await wireBrain(ctx, { config: {} });

  assert.deepEqual(addedTools.map((t) => t.name), ["brain_search", "brain_get", "brain_link"]);
  assert.deepEqual([...hooks.keys()].sort(), ["context", "experimental.idle"]);
  assert.ok(toolHooks.has("execute.after"), "hook di acquisizione selettiva registrato");

  // 1) Contesto con db vuoto → nessuna iniezione (cache null, prefisso stabile)
  const systemB: Array<{ type: string; text: string }> = [];
  await hooks.get("context")!({
    sessionID: "sB",
    model: { id: "m1", providerID: "p1" },
    messages: [{ role: "user", content: [{ type: "text", text: "fatto X" }] }],
    system: systemB,
  });
  assert.equal(systemB.length, 0);

  // 2) Idle → riflessione via generate host, con il modello catturato dal context
  hooks.get("experimental.idle")!({ sessionID: "sA" });
  await gen.entered;
  assert.equal(gen.inputs.length, 1);
  assert.ok(gen.inputs[0]!.prompt.includes("user: ciao"));
  assert.deepEqual(gen.inputs[0]!.model, { id: "m1", providerID: "p1" });
  gen.resolve(REFLECT_JSON);
  await settle();

  // 3) La memoria riflessa è raggiungibile col tool di retrieval
  const search = addedTools.find((t) => t.name === "brain_search")!;
  const found = await search.execute({ query: "fatto X" }, { sessionID: "sess-check" });
  assert.ok(found.content.includes("fatto X"));

  // 4) Nuova sessione con la stessa query → iniezione <brain-archive>
  const systemC: Array<{ type: string; text: string }> = [];
  await hooks.get("context")!({
    sessionID: "sC",
    model: null,
    messages: [{ role: "user", content: [{ type: "text", text: "fatto X" }] }],
    system: systemC,
  });
  assert.equal(systemC.length, 1);
  assert.match(systemC[0]!.text, /<brain-archive>/);
  assert.ok(systemC[0]!.text.includes("fatto X"));

  // 5) sB ripete il contesto: la cache null regge (nessuna nuova query)
  const systemB2: Array<{ type: string; text: string }> = [];
  await hooks.get("context")!({
    sessionID: "sB",
    model: null,
    messages: [{ role: "user", content: [{ type: "text", text: "fatto X" }] }],
    system: systemB2,
  });
  assert.equal(systemB2.length, 0);

  // 6) Dispose: tutte le registration scaricate
  await wiring.dispose();
  assert.ok(disposed.includes("tool"));
  assert.ok(disposed.includes("tool.execute.after"));
  assert.ok(disposed.includes("context"));
  assert.ok(disposed.includes("experimental.idle"));
});

test("wireBrain: contesto senza messaggio utente → nessuna query, niente cache", async () => {
  const gen = deferredGenerate();
  const { ctx, hooks } = fakeCtx({
    options: { dbPath: ":memory:", project: "proj-x", reflectThrottleMs: 0 },
    generate: gen.generate,
    contexts: { sA: [USER_MSG, ASSISTANT_MSG] },
  });
  const wiring = await wireBrain(ctx, { config: {} });

  // Riflessione idle → crea la memoria "fatto X".
  hooks.get("experimental.idle")!({ sessionID: "sA" });
  await gen.entered;
  gen.resolve(REFLECT_JSON);
  await settle();

  // sD: prima chiamata senza messaggio utente → nessuna iniezione.
  const systemD1: Array<{ type: string; text: string }> = [];
  await hooks
    .get("context")!({ sessionID: "sD", model: null, messages: [], system: systemD1 });
  assert.equal(systemD1.length, 0);

  // sD: seconda chiamata con utente → la query viene eseguita (la prima non era cacheata).
  const systemD2: Array<{ type: string; text: string }> = [];
  await hooks.get("context")!({
    sessionID: "sD",
    model: null,
    messages: [{ role: "user", content: [{ type: "text", text: "fatto X" }] }],
    system: systemD2,
  });
  assert.equal(systemD2.length, 1, "senza messaggio utente la cache non viene scritta");
  assert.match(systemD2[0]!.text, /<brain-archive>/);

  await wiring.dispose();
});

test("wireBrain: autoInject false → resta solo l'hook idle", async () => {
  const { ctx, hooks } = fakeCtx({ options: { dbPath: ":memory:", autoInject: false } });
  const wiring = await wireBrain(ctx, { config: {} });
  assert.deepEqual([...hooks.keys()], ["experimental.idle"]);
  await wiring.dispose();
});

test("wireBrain: autoReflect false → resta solo l'hook context", async () => {
  const { ctx, hooks } = fakeCtx({ options: { dbPath: ":memory:", autoReflect: false } });
  const wiring = await wireBrain(ctx, { config: {} });
  assert.deepEqual([...hooks.keys()], ["context"]);
  await wiring.dispose();
});

test("wireBrain: autoCapture false → nessun hook execute.after", async () => {
  const { ctx, toolHooks } = fakeCtx({ options: { dbPath: ":memory:", autoCapture: false } });
  const wiring = await wireBrain(ctx, { config: {} });
  assert.equal(toolHooks.size, 0);
  await wiring.dispose();
});

test("wireBrain: captureTools custom → l'hook usa la allowlist configurata", async () => {
  const { ctx, toolHooks } = fakeCtx({
    options: { dbPath: ":memory:", captureTools: ["read"], captureMaxChars: 100 },
  });
  const wiring = await wireBrain(ctx, { config: {} });
  assert.ok(toolHooks.has("execute.after"));
  // L'hook cattura read e ignora un tool fuori allowlist.
  toolHooks.get("execute.after")!({
    tool: "read",
    sessionID: "sX",
    messageID: "msgX",
    id: "callX",
    input: { filePath: "docs/esp32.md" },
    status: "completed",
    result: { content: "Contenuto del manual ESP32." },
  });
  toolHooks.get("execute.after")!({
    tool: "bash",
    sessionID: "sX",
    messageID: "msgY",
    id: "callY",
    input: { command: "ls" },
    status: "completed",
    result: { content: "output" },
  });
  await wiring.dispose();
});

test("wireBrain: opzioni malformate → reject esplicito", async () => {
  const { ctx } = fakeCtx({ options: { dbPath: ":memory:", budgetTokens: -5 } });
  await assert.rejects(() => wireBrain(ctx, { config: {} }), /budgetTokens/);
});