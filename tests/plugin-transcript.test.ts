import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_TRANSCRIPT_CHARS,
  extractFirstUserText,
  flattenTranscript,
} from "../src/plugin/transcript.ts";

test("flattenTranscript: utente, testo assistant e tool; il resto è saltato", () => {
  const messages = [
    { type: "user", text: "ciao" },
    {
      type: "assistant",
      content: [
        { type: "reasoning", text: "hmm" },
        { type: "text", text: "soluzione" },
        { type: "tool", name: "bash", state: { status: "completed" } },
      ],
    },
    { type: "system", text: "x" },
    { type: "synthetic" },
    { type: "user", text: "   " },
  ];
  const { transcript, messageCount, truncated } = flattenTranscript(messages);
  assert.equal(transcript, "user: ciao\nassistant: soluzione\nassistant tool: bash [completed]");
  assert.equal(messageCount, 2, "solo i messaggi significativi contano per il delta");
  assert.equal(truncated, false);
});

test("flattenTranscript: tool senza nome o stato", () => {
  const { transcript, messageCount } = flattenTranscript([
    { type: "assistant", content: [{ type: "tool" }] },
  ]);
  assert.equal(transcript, "assistant tool: ? [unknown]");
  assert.equal(messageCount, 1);
});

test("flattenTranscript: assistant senza output non conta", () => {
  const { transcript, messageCount } = flattenTranscript([
    { type: "assistant", content: [{ type: "reasoning", text: "solo pensiero" }] },
    { type: "assistant" },
  ]);
  assert.equal(transcript, "");
  assert.equal(messageCount, 0);
});

test("flattenTranscript: tronca alla coda oltre il limite", () => {
  const { transcript, messageCount, truncated } = flattenTranscript(
    [{ type: "user", text: "a".repeat(100) }],
    10,
  );
  assert.equal(truncated, true);
  assert.equal(transcript.length, 10);
  assert.equal(transcript, "a".repeat(10));
  assert.equal(messageCount, 1, "il conteggio non dipende dal troncamento");
});

test("flattenTranscript: spazzatura ignorata", () => {
  const { transcript, messageCount, truncated } = flattenTranscript([
    null,
    42,
    "str",
    { type: "user" },
  ]);
  assert.equal(transcript, "");
  assert.equal(messageCount, 0);
  assert.equal(truncated, false);
});

test("flattenTranscript: il cap di default è 100k caratteri", () => {
  assert.equal(MAX_TRANSCRIPT_CHARS, 100_000);
});

test("extractFirstUserText: text part del primo messaggio utente, concatenati", () => {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "a" },
        { type: "media" },
        { type: "text", text: "b" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "c" }] },
  ];
  assert.equal(extractFirstUserText(messages), "a\nb");
});

test("extractFirstUserText: utente solo-media → continua a cercare", () => {
  const messages = [
    { role: "user", content: [{ type: "media", mime: "image/png" }] },
    { role: "user", content: [{ type: "text", text: "c" }] },
  ];
  assert.equal(extractFirstUserText(messages), "c");
});

test("extractFirstUserText: nessun utente utile → null", () => {
  assert.equal(
    extractFirstUserText([{ role: "assistant", content: [{ type: "text", text: "x" }] }]),
    null,
  );
  assert.equal(extractFirstUserText([null, 42, "str"]), null);
  assert.equal(extractFirstUserText([]), null);
  assert.equal(extractFirstUserText([{ role: "user" }]), null);
  assert.equal(
    extractFirstUserText([{ role: "user", content: [{ type: "text", text: "  " }] }]),
    null,
  );
});