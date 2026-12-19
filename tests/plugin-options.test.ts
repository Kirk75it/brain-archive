import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultDbPath, expandHome } from "../src/core/index.ts";
import { DEFAULT_CAPTURE_TOOLS } from "../src/plugin/capture.ts";
import {
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_REFLECT_MAX_HOPS,
  DEFAULT_REFLECT_MAX_SEEDS,
  DEFAULT_REFLECT_THROTTLE_MS,
  resolveOptions,
  type BrainPluginOptions,
} from "../src/plugin/options.ts";

test("resolveOptions: default con config vuota", () => {
  const opts = resolveOptions({}, {});
  assert.equal(opts.dbPath, expandHome(defaultDbPath()));
  assert.equal(opts.dbPath, join(homedir(), ".brain", "brain.db"));
  assert.equal(opts.budgetTokens, DEFAULT_BUDGET_TOKENS);
  assert.equal(opts.budgetTokens, 2000);
  assert.equal(opts.autoInject, true);
  assert.equal(opts.autoReflect, true);
  assert.equal(opts.reflectThrottleMs, DEFAULT_REFLECT_THROTTLE_MS);
  assert.equal(opts.reflectThrottleMs, 300_000);
  assert.equal(opts.project, null);
});

test("resolveOptions: fallback alla config dell'operatore", () => {
  const opts = resolveOptions({}, { dbPath: "~/custom/brain.db", budgetTokens: 500 });
  assert.equal(opts.dbPath, expandHome("~/custom/brain.db"));
  assert.equal(opts.budgetTokens, 500);
});

test("resolveOptions: le opzioni del plugin hanno priorità sulla config", () => {
  const opts = resolveOptions(
    { dbPath: "~/raw.db", budgetTokens: 100, project: "proj-raw" },
    { dbPath: "~/cfg.db", budgetTokens: 500 },
  );
  assert.equal(opts.dbPath, expandHome("~/raw.db"));
  assert.equal(opts.budgetTokens, 100);
  assert.equal(opts.project, "proj-raw");
});

test("resolveOptions: ~ espanso", () => {
  assert.equal(resolveOptions({ dbPath: "~" }, {}).dbPath, homedir());
});

test("resolveOptions: reflectThrottleMs 0 è ammesso (mai throttling)", () => {
  assert.equal(resolveOptions({ reflectThrottleMs: 0 }, {}).reflectThrottleMs, 0);
});

test("resolveOptions: default di acquisizione e retrieval (D16/D17)", () => {
  const opts = resolveOptions({}, {});
  assert.equal(opts.autoCapture, true);
  assert.deepEqual(opts.captureTools, [...DEFAULT_CAPTURE_TOOLS]);
  assert.deepEqual(opts.captureTools, ["read", "skill", "webfetch", "fetch"]);
  assert.equal(opts.captureMaxChars, 4000);
  assert.equal(opts.reflectMaxSeeds, DEFAULT_REFLECT_MAX_SEEDS);
  assert.equal(opts.reflectMaxSeeds, 8);
  assert.equal(opts.reflectMaxHops, DEFAULT_REFLECT_MAX_HOPS);
  assert.equal(opts.reflectMaxHops, 2);
  assert.equal(opts.reflectBudgetTokens, DEFAULT_BUDGET_TOKENS);
});

test("resolveOptions: override espliciti di acquisizione e retrieval", () => {
  const opts = resolveOptions(
    {
      autoCapture: false,
      captureTools: ["read"],
      captureMaxChars: 500,
      reflectMaxSeeds: 3,
      reflectMaxHops: 0,
      reflectBudgetTokens: 800,
    },
    {},
  );
  assert.equal(opts.autoCapture, false);
  assert.deepEqual(opts.captureTools, ["read"]);
  assert.equal(opts.captureMaxChars, 500);
  assert.equal(opts.reflectMaxSeeds, 3);
  assert.equal(opts.reflectMaxHops, 0, "0 hop è ammesso (solo seed)");
  assert.equal(opts.reflectBudgetTokens, 800);
});

test("resolveOptions: errori espliciti su capture/retrieval", () => {
  const bad = (value: unknown) => value as unknown as BrainPluginOptions;
  assert.throws(
    () => resolveOptions(bad({ autoCapture: "sì" }), {}),
    /options\.autoCapture deve essere un booleano/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureTools: "read" }), {}),
    /options\.captureTools deve essere un array di stringhe non vuote/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureTools: ["read", "  "] }), {}),
    /options\.captureTools deve essere un array di stringhe non vuote/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureMaxChars: 0 }), {}),
    /options\.captureMaxChars deve essere un intero > 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureMaxChars: 1.5 }), {}),
    /options\.captureMaxChars deve essere un intero > 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ reflectMaxSeeds: 0 }), {}),
    /options\.reflectMaxSeeds deve essere un intero > 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ reflectMaxHops: -1 }), {}),
    /options\.reflectMaxHops deve essere un intero >= 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ reflectBudgetTokens: 0 }), {}),
    /options\.reflectBudgetTokens deve essere un intero > 0/,
  );
});

test("resolveOptions: errori espliciti, mai default silenziosi", () => {
  const bad = (value: unknown) => value as unknown as BrainPluginOptions;
  assert.throws(() => resolveOptions(bad([]), {}), /options deve essere un oggetto/);
  assert.throws(() => resolveOptions(bad(null), {}), /options deve essere un oggetto/);
  assert.throws(
    () => resolveOptions(bad({ dbPath: 123 }), {}),
    /options\.dbPath deve essere una stringa non vuota/,
  );
  assert.throws(
    () => resolveOptions(bad({ dbPath: "   " }), {}),
    /options\.dbPath deve essere una stringa non vuota/,
  );
  assert.throws(
    () => resolveOptions(bad({ autoInject: "yes" }), {}),
    /options\.autoInject deve essere un booleano/,
  );
  assert.throws(
    () => resolveOptions(bad({ reflectThrottleMs: -1 }), {}),
    /options\.reflectThrottleMs deve essere un numero >= 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ budgetTokens: 0 }), {}),
    /options\.budgetTokens deve essere un numero > 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ project: "" }), {}),
    /options\.project deve essere una stringa non vuota/,
  );
  assert.throws(
    () => resolveOptions({}, { dbPath: 5 as unknown as string }),
    /config\.dbPath deve essere una stringa non vuota/,
  );
});