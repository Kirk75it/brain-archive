import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultDbPath, expandHome } from "../src/core/index.ts";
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

test("resolveOptions: default di acquisizione e retrieval (D16/D17/D21)", () => {
  const opts = resolveOptions({}, {});
  assert.equal(opts.autoCapture, true);
  assert.equal(
    opts.captureTools,
    null,
    "senza allowlist esplicita governano le categorie (D21)",
  );
  assert.deepEqual(opts.captureCategories, {});
  assert.equal(opts.captureMaxChars, 4000);
  assert.equal(opts.reflectMaxSeeds, DEFAULT_REFLECT_MAX_SEEDS);
  assert.equal(opts.reflectMaxSeeds, 8);
  assert.equal(opts.reflectMaxHops, DEFAULT_REFLECT_MAX_HOPS);
  assert.equal(opts.reflectMaxHops, 2);
  assert.equal(opts.reflectBudgetTokens, DEFAULT_BUDGET_TOKENS);
});

test("resolveOptions: captureCategories valida e passa il subset utente (D21)", () => {
  const opts = resolveOptions(
    {
      captureCategories: {
        "document-search": { enabled: true, maxChars: 1200, tools: ["grep"] },
        "command-exec": { enabled: false },
      },
    },
    {},
  );
  assert.deepEqual(opts.captureCategories, {
    "document-search": { enabled: true, maxChars: 1200, tools: ["grep"] },
    "command-exec": { enabled: false },
  });
});

test("resolveOptions: errori espliciti su captureCategories (mai default silenziosi)", () => {
  const bad = (value: unknown) => value as unknown as BrainPluginOptions;
  assert.throws(
    () => resolveOptions(bad({ captureCategories: "x" }), {}),
    /options\.captureCategories deve essere un oggetto/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: [] }), {}),
    /options\.captureCategories deve essere un oggetto/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { everything: {} } }), {}),
    /options\.captureCategories\.everything non è una categoria nota \(file-read, document-search, documentation, command-exec, file-modify\)/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { read: {} } }), {}),
    /non è una categoria nota/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { documentation: "x" } }), {}),
    /options\.captureCategories\.documentation deve essere un oggetto/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { documentation: { enabled: "sì" } } }), {}),
    /options\.captureCategories\.documentation\.enabled deve essere un booleano/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { documentation: { maxChars: 0 } } }), {}),
    /options\.captureCategories\.documentation\.maxChars deve essere un intero > 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { documentation: { maxChars: 1.5 } } }), {}),
    /options\.captureCategories\.documentation\.maxChars deve essere un intero > 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { documentation: { tools: "read" } } }), {}),
    /options\.captureCategories\.documentation\.tools deve essere un array di stringhe non vuote/,
  );
  assert.throws(
    () => resolveOptions(bad({ captureCategories: { documentation: { tools: ["read", " "] } } }), {}),
    /options\.captureCategories\.documentation\.tools deve essere un array di stringhe non vuote/,
  );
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

test("resolveOptions: limiti dell'iniezione (default 8 ricerche / 2 aggiornamenti)", () => {
  const bad = (value: unknown) => value as unknown as BrainPluginOptions;
  const opts = resolveOptions({}, {});
  assert.equal(opts.injectionMaxSearches, 8);
  assert.equal(opts.injectionMaxUpdates, 2);
  const custom = resolveOptions({ injectionMaxSearches: 3, injectionMaxUpdates: 1 }, {});
  assert.equal(custom.injectionMaxSearches, 3);
  assert.equal(custom.injectionMaxUpdates, 1);
  assert.throws(
    () => resolveOptions(bad({ injectionMaxSearches: 0 }), {}),
    /options\.injectionMaxSearches deve essere un intero > 0/,
  );
  assert.throws(
    () => resolveOptions(bad({ injectionMaxUpdates: 1.5 }), {}),
    /options\.injectionMaxUpdates deve essere un intero > 0/,
  );
});