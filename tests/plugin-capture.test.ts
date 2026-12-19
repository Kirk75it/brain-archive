import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { listAcquisitions } from "../src/core/acquisition.ts";
import {
  DEFAULT_CAPTURE_CATEGORIES,
  DEFAULT_CAPTURE_MAX_CHARS,
  DEFAULT_CAPTURE_TOOLS,
  containsSecrets,
  createCaptureHook,
  extractResultText,
  planApply,
  planCapture,
  planCaptureForTool,
  resolveCategories,
} from "../src/plugin/capture.ts";

const READ_INPUT = { filePath: "docs/api.md" };
const READ_RESULT = { content: "# API\n\nGli endpoint sono /v1/things" };

function afterCall(overrides: Record<string, unknown> = {}) {
  return {
    tool: "read",
    sessionID: "sA",
    messageID: "msg-1",
    id: "call-1",
    status: "completed",
    input: READ_INPUT,
    result: READ_RESULT,
    ...overrides,
  };
}

test("planCapture: read → file con location da offset/limit", () => {
  assert.deepEqual(planCapture("read", READ_INPUT), { sourceKind: "file", sourceRef: "docs/api.md" });
  assert.deepEqual(planCapture("read", { filePath: "a.ts", offset: 10, limit: 30 }), {
    sourceKind: "file",
    sourceRef: "a.ts",
    location: "L10-40",
  });
  assert.deepEqual(planCapture("read", { path: "b.ts", offset: 5 }), {
    sourceKind: "file",
    sourceRef: "b.ts",
    location: "L5",
  });
  assert.equal(planCapture("read", {}), null, "senza path non c'è fonte");
  assert.equal(planCapture("read", "str"), null, "input non-oggetto");
});

test("planCapture: skill → skill; webfetch/fetch → url; altri tool → null", () => {
  assert.deepEqual(planCapture("skill", { name: "loom-port-llm" }), {
    sourceKind: "skill",
    sourceRef: "loom-port-llm",
  });
  assert.deepEqual(planCapture("webfetch", { url: "https://ex.am/p" }), {
    sourceKind: "url",
    sourceRef: "https://ex.am/p",
  });
  assert.deepEqual(planCapture("fetch", { uri: "https://ex.am/q" }), {
    sourceKind: "url",
    sourceRef: "https://ex.am/q",
  });
  assert.equal(planCapture("bash", { command: "ls" }), null);
  assert.equal(planCapture("grep", { pattern: "x" }), null);
});

test("planApply: solo edit/write, con path", () => {
  assert.equal(planApply("edit", { filePath: "docs/api.md" }), "docs/api.md");
  assert.equal(planApply("write", { path: "src/x.ts" }), "src/x.ts");
  assert.equal(planApply("read", READ_INPUT), null);
  assert.equal(planApply("edit", "str"), null);
});

test("extractResultText: content stringa, part text, fallback output, troncamento", () => {
  assert.equal(extractResultText(READ_RESULT, 100), "# API\n\nGli endpoint sono /v1/things");
  assert.equal(
    extractResultText({ content: [{ type: "text", text: "a" }, { type: "media" }, { type: "text", text: "b" }] }, 100),
    "a\nb",
  );
  assert.equal(extractResultText({ output: "test ok" }, 100), "test ok");
  assert.equal(extractResultText({ output: { a: 1 } }, 100), '{"a":1}');
  assert.equal(extractResultText({ content: "x".repeat(50) }, 10), "x".repeat(10), "tronca alla testa");
  assert.equal(extractResultText({}, 100), null);
  assert.equal(extractResultText({ content: "   " }, 100), null);
  assert.equal(extractResultText(null, 100), null);
});

test("containsSecrets: pattern noti; testo pulito no", () => {
  assert.ok(containsSecrets("-----BEGIN OPENSSH PRIVATE KEY-----"));
  assert.ok(containsSecrets("chiave: sk-abc123456789xxxx"));
  assert.ok(containsSecrets("api_key = supersecretvalue"));
  assert.ok(containsSecrets("Authorization: Bearer abcdefghijklmnopqrst"));
  assert.ok(!containsSecrets("# API\n\nGli endpoint sono /v1/things"));
  assert.ok(!containsSecrets("token tokenizer è un concettosimpatico"));
});

test("createCaptureHook: read completato → acquisito; dedup via times_captured", () => {
  const db = openBrain();
  const hook = createCaptureHook({ db });
  hook.onToolAfter(afterCall());
  hook.onToolAfter(afterCall());
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1, "dedup (sessione, hash) nel core");
  assert.equal(rows[0]!.timesCaptured, 2);
  assert.equal(rows[0]!.sourceRef, "docs/api.md");
  assert.equal(rows[0]!.toolCallId, "call-1");
});

test("createCaptureHook: scarta status non-completed, tool fuori allowlist, input invalido", () => {
  const db = openBrain();
  const hook = createCaptureHook({ db });
  hook.onToolAfter(afterCall({ status: "error" }));
  hook.onToolAfter(afterCall({ tool: "bash", input: { command: "cat docs/api.md" } }));
  hook.onToolAfter(afterCall({ input: {} }));
  hook.onToolAfter(null);
  hook.onToolAfter("str");
  hook.onToolAfter({});
  hook.onToolAfter(afterCall({ sessionID: "" }));
  assert.deepEqual(listAcquisitions(db, "sA"), [], "nulla catturato, mai throw");
});

test("createCaptureHook: segreti → estratto scartato e loggato", () => {
  const db = openBrain();
  const logs: string[] = [];
  const hook = createCaptureHook({ db, log: (m) => logs.push(m) });
  hook.onToolAfter(
    afterCall({ result: { content: "config:\napi_key = abc123xyz999\n" } }),
  );
  assert.deepEqual(listAcquisitions(db, "sA"), []);
  assert.ok(logs.some((l) => l.includes("estratto scartato (segreti)")));
});

test("createCaptureHook: edit/write → markApplied sulla fonte letta", () => {
  const db = openBrain();
  const hook = createCaptureHook({ db });
  hook.onToolAfter(afterCall());
  hook.onToolAfter(
    afterCall({ tool: "edit", input: { filePath: "docs/api.md" }, result: { content: "ok" } }),
  );
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1, "edit non produce una nuova acquisizione");
  assert.equal(rows[0]!.status, "applied");
});

test("createCaptureHook: allowlist e maxChars configurabili", () => {
  const db = openBrain();
  const hook = createCaptureHook({ db, tools: ["skill"], maxChars: 5 });
  hook.onToolAfter(afterCall()); // read fuori allowlist → ignorato
  hook.onToolAfter(
    afterCall({ tool: "skill", input: { name: "loom-port-llm" }, result: { content: "abcdefghij" } }),
  );
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.sourceKind, "skill");
  assert.equal(rows[0]!.content, "abcde", "troncato a maxChars");
});

test("createCaptureHook: default esportati stabili", () => {
  assert.deepEqual([...DEFAULT_CAPTURE_TOOLS], ["read", "skill", "webfetch", "fetch"]);
  // Categorie di default (D21): comportamento storico invariato — search/exec
  // opt-in, file-modify = marker di apply.
  assert.deepEqual(DEFAULT_CAPTURE_CATEGORIES["file-read"], { enabled: true, tools: ["read"] });
  assert.deepEqual(DEFAULT_CAPTURE_CATEGORIES["documentation"], {
    enabled: true,
    tools: ["webfetch", "fetch", "skill"],
  });
  assert.deepEqual(DEFAULT_CAPTURE_CATEGORIES["document-search"], {
    enabled: false,
    maxChars: 2000,
    tools: ["grep", "glob"],
  });
  assert.deepEqual(DEFAULT_CAPTURE_CATEGORIES["command-exec"], {
    enabled: false,
    maxChars: 2000,
    tools: ["bash"],
  });
  assert.deepEqual(DEFAULT_CAPTURE_CATEGORIES["file-modify"], { enabled: true, tools: ["edit", "write"] });
});

test("resolveCategories: default, limite globale e override per categoria", () => {
  const def = resolveCategories(undefined, undefined);
  assert.deepEqual(def["file-read"], { enabled: true, maxChars: DEFAULT_CAPTURE_MAX_CHARS, tools: ["read"] });
  assert.deepEqual(def["documentation"], {
    enabled: true,
    maxChars: DEFAULT_CAPTURE_MAX_CHARS,
    tools: ["webfetch", "fetch", "skill"],
  });
  assert.deepEqual(def["document-search"], { enabled: false, maxChars: 2000, tools: ["grep", "glob"] });
  assert.deepEqual(def["file-modify"], { enabled: true, maxChars: DEFAULT_CAPTURE_MAX_CHARS, tools: ["edit", "write"] });

  const glob = resolveCategories(undefined, 500);
  assert.equal(glob["file-read"]!.maxChars, 500, "il globale alimenta le categorie senza limite proprio");
  assert.equal(glob["documentation"]!.maxChars, 500);
  assert.equal(glob["document-search"]!.maxChars, 2000, "il limite proprio ha la priorità sul globale");

  const ov = resolveCategories({ "command-exec": { enabled: true, maxChars: 10, tools: ["run"] } }, undefined);
  assert.deepEqual(ov["command-exec"], { enabled: true, maxChars: 10, tools: ["run"] });
});

test("planCaptureForTool: mappa tool→fonte per categoria (D21)", () => {
  const cats = resolveCategories(undefined, undefined);
  assert.deepEqual(planCaptureForTool("read", { filePath: "a.ts", offset: 10, limit: 30 }, cats), {
    category: "file-read",
    plan: { sourceKind: "file", sourceRef: "a.ts", location: "L10-40" },
  });
  assert.deepEqual(planCaptureForTool("skill", { name: "loom-port-llm" }, cats), {
    category: "documentation",
    plan: { sourceKind: "skill", sourceRef: "loom-port-llm" },
  });
  assert.deepEqual(planCaptureForTool("grep", { pattern: "TODO", path: "src" }, cats), {
    category: "document-search",
    plan: { sourceKind: "text", sourceRef: "TODO" },
  });
  const bash = planCaptureForTool("bash", { command: "ls -la" }, cats);
  assert.equal(bash!.category, "command-exec");
  assert.equal(bash!.plan.sourceRef, "cmd: ls -la");
  assert.equal(planCaptureForTool("edit", { filePath: "a.ts" }, cats), null, "file-modify: nessun contenuto");
  assert.equal(planCaptureForTool("sconosciuto", {}, cats), null);
  // Tool custom mappato da una categoria configurata (niente più silent-drop).
  const custom = resolveCategories({ documentation: { tools: ["mydocs"] } }, undefined);
  assert.deepEqual(planCaptureForTool("mydocs", { url: "https://x" }, custom), {
    category: "documentation",
    plan: { sourceKind: "url", sourceRef: "https://x" },
  });
});

test("createCaptureHook: document-search disattivato di default; opt-in → testo", () => {
  const db = openBrain();
  const off = createCaptureHook({ db });
  off.onToolAfter(afterCall({ tool: "grep", input: { pattern: "TODO" }, result: { content: "src/x.ts:12" } }));
  assert.deepEqual(listAcquisitions(db, "sA"), [], "grep non catturato di default");

  const on = createCaptureHook({ db, categories: { "document-search": { enabled: true } } });
  on.onToolAfter(
    afterCall({ tool: "grep", input: { pattern: "TODO", path: "src" }, result: { content: "src/x.ts:12:TODO" } }),
  );
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.sourceKind, "text");
  assert.equal(rows[0]!.sourceRef, "TODO");
});

test("createCaptureHook: command-exec opt-in con limite proprio (2000)", () => {
  const db = openBrain();
  const hook = createCaptureHook({ db, categories: { "command-exec": { enabled: true } } });
  hook.onToolAfter(
    afterCall({
      tool: "bash",
      input: { command: `npm test ${"y".repeat(3000)}` },
      result: { content: "z".repeat(5000) },
    }),
  );
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.sourceKind, "text");
  assert.ok(rows[0]!.sourceRef.startsWith("cmd: npm test "));
  assert.ok(rows[0]!.sourceRef.length <= "cmd: ".length + 120, "commandRef troncato a 120");
  assert.equal(rows[0]!.content.length, 2000, "limite proprio della categoria, non il globale");
});

test("createCaptureHook: tool custom mappato via captureCategories → catturato", () => {
  const db = openBrain();
  const hook = createCaptureHook({
    db,
    categories: { documentation: { tools: ["mydocs"] } },
  });
  hook.onToolAfter(
    afterCall({ tool: "mydocs", input: { url: "https://ex.am/doc" }, result: { content: "documento" } }),
  );
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.sourceKind, "url");
  assert.equal(rows[0]!.sourceRef, "https://ex.am/doc");
});

test("createCaptureHook: captureTools restringe e segnala una volta i tool non mappati", () => {
  const db = openBrain();
  const logs: string[] = [];
  const hook = createCaptureHook({
    db,
    tools: ["read", "mytool"],
    log: (m, d) => logs.push(d === undefined ? m : `${m}: ${String(d)}`),
  });
  hook.onToolAfter(afterCall({ tool: "mytool", input: { url: "https://x" }, result: { content: "c" } }));
  hook.onToolAfter(afterCall({ tool: "mytool", input: { url: "https://x" }, result: { content: "c" } }));
  hook.onToolAfter(afterCall()); // read è nell'allowlist → catturato
  assert.equal(
    logs.filter((l) => l.includes("nessuna categoria lo mappa")).length,
    1,
    "warning una volta sola per nome",
  );
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.sourceRef, "docs/api.md");
});

test("createCaptureHook: file-modify disabilitato → edit non marca applied", () => {
  const db = openBrain();
  const hook = createCaptureHook({ db, categories: { "file-modify": { enabled: false } } });
  hook.onToolAfter(afterCall()); // read docs/api.md
  hook.onToolAfter(
    afterCall({ tool: "edit", input: { filePath: "docs/api.md" }, result: { content: "ok" } }),
  );
  const rows = listAcquisitions(db, "sA");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "read", "senza marker di apply la fonte resta letta");
});