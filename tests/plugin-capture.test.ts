import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { listAcquisitions } from "../src/core/acquisition.ts";
import {
  DEFAULT_CAPTURE_TOOLS,
  containsSecrets,
  createCaptureHook,
  extractResultText,
  planApply,
  planCapture,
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
});