import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain, type BrainDb } from "../src/core/schema.ts";
import { listMemories } from "../src/core/memories.ts";
import { listRuns } from "../src/core/runs.ts";
import { createReflectTrigger } from "../src/plugin/reflect-trigger.ts";
import { FakeProvider } from "./helpers.ts";
import type { LlmProvider } from "../src/core/provider.ts";

const reflectJson = (content: string) =>
  JSON.stringify({ memories: [{ kind: "knowledge", content }], edges: [], aliases: [] });

const USER = { type: "user", text: "ciao" };
const ASSISTANT = { type: "assistant", content: [{ type: "text", text: "-ok" }] };

function setup(opts: {
  script?: Array<string | Error>;
  provider?: LlmProvider;
  throttleMs?: number;
  maxStates?: number;
  project?: string | null;
  contexts?: Record<string, readonly unknown[]>;
} = {}) {
  const db: BrainDb = openBrain();
  const logs: string[] = [];
  const contexts: Record<string, readonly unknown[]> = opts.contexts ?? {};
  let clock = 1_000_000;
  const provider = opts.provider ?? new FakeProvider(opts.script ?? [reflectJson("fatto X")]);
  const trigger = createReflectTrigger({
    db,
    provider,
    project: opts.project ?? null,
    throttleMs: opts.throttleMs ?? 300_000,
    getContext: async (sessionID) => contexts[sessionID] ?? [],
    now: () => clock,
    log: (message, detail) => {
      logs.push(detail === undefined ? message : `${message}: ${String(detail)}`);
    },
    ...(opts.maxStates !== undefined ? { maxStates: opts.maxStates } : {}),
  });
  return {
    db,
    provider,
    trigger,
    logs,
    contexts,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test("trigger: primo idle → riflessione, memoria, contatore e log", async () => {
  const s = setup({ contexts: { sA: [USER, ASSISTANT] } });
  await s.trigger.onIdle("sA");
  assert.equal((s.provider as FakeProvider).calls.length, 1);
  assert.equal(listMemories(s.db).length, 1);
  assert.equal(s.trigger.states.get("sA")!.lastReflectedCount, 2);
  assert.ok(s.logs.some((l) => /riflessi 1 memorie, 0 archi proposti, 0 alias/.test(l)));
  // Il transcript appiattito arriva davvero al provider.
  assert.ok((s.provider as FakeProvider).calls[0]![1]!.content.includes("user: ciao"));
});

test("trigger: throttle — idle immediato non richiama il provider", async () => {
  const s = setup({ contexts: { sA: [USER, ASSISTANT] } });
  await s.trigger.onIdle("sA");
  await s.trigger.onIdle("sA");
  assert.equal((s.provider as FakeProvider).calls.length, 1);
});

test("trigger: delta — stessi messaggi oltre il throttle → nessuna nuova chiamata", async () => {
  const s = setup({ contexts: { sA: [USER, ASSISTANT] } });
  await s.trigger.onIdle("sA");
  s.advance(300_001);
  await s.trigger.onIdle("sA");
  assert.equal((s.provider as FakeProvider).calls.length, 1);
  assert.equal(s.trigger.states.get("sA")!.lastReflectedCount, 2);
});

test("trigger: nuovi messaggi → nuova riflessione e contatore aggiornato", async () => {
  const s = setup({
    script: [reflectJson("fatto X"), reflectJson("fatto Y")],
    contexts: { sA: [USER, ASSISTANT] },
  });
  await s.trigger.onIdle("sA");
  s.contexts["sA"] = [...(s.contexts["sA"] as unknown[]), { type: "user", text: "un'altra cosa" }];
  s.advance(300_001);
  await s.trigger.onIdle("sA");
  assert.equal((s.provider as FakeProvider).calls.length, 2);
  assert.equal(s.trigger.states.get("sA")!.lastReflectedCount, 3);
  assert.equal(listMemories(s.db).length, 2);
});

test("trigger: getContext che fallisce → log, nessuna chiamata, non rigetta", async () => {
  const db = openBrain();
  const logs: string[] = [];
  const provider = new FakeProvider([reflectJson("fatto X")]);
  const trigger = createReflectTrigger({
    db,
    provider,
    project: null,
    throttleMs: 0,
    getContext: async () => {
      throw new Error("ctx ko");
    },
    log: (message) => logs.push(message),
  });
  await trigger.onIdle("sA"); // non deve rigettare
  assert.equal(provider.calls.length, 0);
  assert.ok(logs.some((l) => l.includes("lettura contesto sessione fallita")));
});

test("trigger: provider ko → contatore invariato, run error, riprovabile oltre il throttle", async () => {
  let mode: "fail" | "ok" = "fail";
  const provider: LlmProvider = {
    name: "flaky",
    async complete() {
      if (mode === "fail") throw new Error("boom");
      return reflectJson("fatto X");
    },
  };
  const db = openBrain();
  const logs: string[] = [];
  let clock = 1_000_000;
  const trigger = createReflectTrigger({
    db,
    provider,
    project: null,
    throttleMs: 300_000,
    getContext: async () => [USER, ASSISTANT],
    now: () => clock,
    log: (message) => logs.push(message),
  });
  await trigger.onIdle("sA");
  assert.equal(trigger.states.get("sA")!.lastReflectedCount, 0, "il contatore avanza solo a successo");
  assert.ok(logs.some((l) => l.includes("riflessione fallita")));
  const runs = listRuns(db);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, "error");

  clock += 300_001;
  mode = "ok";
  await trigger.onIdle("sA");
  assert.equal(trigger.states.get("sA")!.lastReflectedCount, 2);
  assert.equal(listMemories(db).length, 1);
});

test("trigger: inFlight — idle concorrenti producono una sola riflessione", async () => {
  let completeCalls = 0;
  let resolveComplete!: (value: string) => void;
  const provider: LlmProvider = {
    name: "deferred",
    async complete() {
      completeCalls += 1;
      return new Promise<string>((resolve) => {
        resolveComplete = resolve;
      });
    },
  };
  const s = setup({ provider, contexts: { sA: [USER, ASSISTANT] } });
  const first = s.trigger.onIdle("sA");
  await new Promise((resolve) => setTimeout(resolve, 0)); // lascia arrivare la chiamata
  assert.equal(completeCalls, 1);
  assert.equal(s.trigger.states.get("sA")!.inFlight, true);
  await s.trigger.onIdle("sA"); // inFlight → ritorna subito
  assert.equal(completeCalls, 1, "inFlight blocca la seconda riflessione");
  resolveComplete(reflectJson("fatto X"));
  await first;
  assert.equal(completeCalls, 1);
  assert.equal(s.trigger.states.get("sA")!.lastReflectedCount, 2);
  assert.equal(s.trigger.states.get("sA")!.inFlight, false);
});

test("trigger: transcript vuoto (solo system) → nessuna chiamata", async () => {
  const s = setup({ contexts: { sX: [{ type: "system", text: "rumore" }] } });
  await s.trigger.onIdle("sX");
  assert.equal((s.provider as FakeProvider).calls.length, 0);
});

test("trigger: maxStates → scarta la sessione più vecchia", async () => {
  const s = setup({
    script: [reflectJson("fatto 1"), reflectJson("fatto 2"), reflectJson("fatto 3")],
    throttleMs: 0,
    maxStates: 2,
    contexts: { s1: [USER], s2: [USER], s3: [USER] },
  });
  await s.trigger.onIdle("s1");
  await s.trigger.onIdle("s2");
  await s.trigger.onIdle("s3");
  assert.equal(s.trigger.states.size, 2);
  assert.ok(!s.trigger.states.has("s1"), "la sessione più vecchia è stata scartata");
  assert.ok(s.trigger.states.has("s2"));
  assert.ok(s.trigger.states.has("s3"));
});

test("trigger: project reach reflection → memoria scoped", async () => {
  const s = setup({ project: "proj-t", contexts: { sA: [USER, ASSISTANT] } });
  await s.trigger.onIdle("sA");
  const memories = listMemories(s.db);
  assert.equal(memories.length, 1);
  assert.equal(memories[0]!.project, "proj-t");
});