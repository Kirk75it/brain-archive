import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_QUERY_MAX_CHARS,
  MAX_TRANSCRIPT_CHARS,
  buildReflectQuery,
  buildReflectQueryForWindow,
  extractFirstUserText,
  flattenTranscript,
  flattenWindow,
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

test("flattenWindow: salta i primi N significativi, il conteggio è sempre totale", () => {
  const messages = [
    { type: "user", text: "uno" },
    { type: "assistant", content: [{ type: "text", text: "risposta-uno" }] },
    { type: "user", text: "due" },
    { type: "assistant", content: [{ type: "text", text: "risposta-due" }] },
  ];
  const full = flattenWindow(messages, 0);
  assert.equal(full.messageCount, 4);
  assert.equal(full.transcript, "user: uno\nassistant: risposta-uno\nuser: due\nassistant: risposta-due");

  // Dalla coda: solo gli ultimi 2 significativi, messageCount invariato.
  const tail = flattenWindow(messages, 2);
  assert.equal(tail.transcript, "user: due\nassistant: risposta-due");
  assert.equal(tail.messageCount, 4, "il delta idle→idle lavora sul totale, non sulla finestra");

  // Oltre la fine: finestra vuota ma conteggio intatto.
  const none = flattenWindow(messages, 9);
  assert.equal(none.transcript, "");
  assert.equal(none.messageCount, 4);

  // I non-significativi non consumano posti nella finestra.
  const withNoise = [
    { type: "system", text: "x" },
    { type: "user", text: "uno" },
    { type: "reasoning" },
    { type: "user", text: "due" },
  ];
  const windowed = flattenWindow(withNoise, 1);
  assert.equal(windowed.transcript, "user: due");
  assert.equal(windowed.messageCount, 2);
});

test("flattenWindow: il troncamento vale sulla finestra prodotta", () => {
  const messages = [
    { type: "user", text: "a".repeat(50) },
    { type: "user", text: "b".repeat(50) },
  ];
  const { transcript, truncated, messageCount } = flattenWindow(messages, 1, 10);
  assert.equal(truncated, true);
  assert.equal(transcript, "b".repeat(10));
  assert.equal(messageCount, 2);
});

test("flattenWindow: presentedFrom — finestra intera senza troncatura, prima sezione presentata con troncatura (D24)", () => {
  const messages = [
    { type: "user", text: "uno" },
    { type: "assistant", content: [{ type: "text", text: "risposta-uno" }] },
    { type: "user", text: "due" },
  ];
  // Senza troncatura: presentedFrom = fromSignificant.
  assert.equal(flattenWindow(messages, 0).presentedFrom, 0);
  assert.equal(flattenWindow(messages, 1).presentedFrom, 1);
  assert.equal(flattenWindow(messages, 9).presentedFrom, 3, "finestra vuota → fine del conteggio");

  // Troncatura: righe da 105 char ("user: " + 100); unito = 317, maxChars 210
  // → taglio a 107. Offset: msg0=0, msg1=106, msg2=212 → il primo
  // integralmente trattenuto è msg2 → presentedFrom=2 (msg1 è parziale).
  const big = [
    { type: "user", text: "x".repeat(100) },
    { type: "user", text: "y".repeat(100) },
    { type: "user", text: "z".repeat(100) },
  ];
  const r = flattenWindow(big, 0, 210);
  assert.equal(r.truncated, true);
  assert.equal(r.presentedFrom, 2);
  assert.ok(r.transcript.endsWith("z".repeat(100)), "tiene la coda");

  // Troncatura che parte a metà finestra: from=1 → presentedFrom relativo
  // alla finestra.
  const r2 = flattenWindow(big, 1, 150);
  // Finestra = msg1+msg2 (211 char) > 150 → taglio a 61; offset finestra:
  // msg1=0, msg2=106 → primo trattenuto integralmente = msg2 → 1+1 = 2.
  assert.equal(r2.truncated, true);
  assert.equal(r2.presentedFrom, 2);
});

test("buildReflectQuery: testi utente concatenati, il resto ignorato", () => {
  const messages = [
    { type: "system", text: "rumore" },
    { type: "user", text: "come funziona X?" },
    { type: "assistant", content: [{ type: "text", text: "esito" }] },
    { type: "user", text: "e Y?" },
    { type: "user", text: "   " },
  ];
  assert.equal(buildReflectQuery(messages), "come funziona X?\ne Y?");
});

test("buildReflectQuery: nessun messaggio utente → null; cap a maxChars", () => {
  assert.equal(buildReflectQuery([{ type: "assistant", content: [] }]), null);
  assert.equal(buildReflectQuery([]), null);
  assert.equal(buildReflectQuery([null, 42, "str"]), null);

  const long = "x".repeat(100);
  const query = buildReflectQuery([{ type: "user", text: long }], 30);
  assert.equal(query, "x".repeat(30));
  assert.equal(DEFAULT_QUERY_MAX_CHARS, 2_000);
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

test("buildReflectQueryForWindow: la finestra domina, il topic iniziale non inquina", () => {
  const messages = [
    { type: "user", text: "parliamo di ricette di pasta" }, // sig 0
    { type: "assistant", content: [{ type: "text", text: "la carbonara usa guanciale" }] }, // sig 1
    { type: "assistant", content: [] }, // non significativo
    { type: "user", text: "configura l'ESP32 per il progetto" }, // sig 2
  ];
  const query = buildReflectQueryForWindow({ messages, fromSignificant: 2 });
  assert.ok(query);
  assert.ok(query.includes("configura l'ESP32 per il progetto"));
  assert.ok(!query.includes("pasta"), "il vecchio topic non entra nella query");
  assert.ok(!query.includes("carbonara"));
});

test("buildReflectQueryForWindow: fonti degli estratti pending incluse (dedup)", () => {
  const messages = [{ type: "user", text: "sistema la HAL" }];
  const query = buildReflectQueryForWindow({
    messages,
    fromSignificant: 0,
    acquisitionRefs: ["docs/esp32-hal.md", "docs/esp32-hal.md", "  ", "https://x.dev/y"],
  });
  assert.ok(query);
  assert.ok(query.includes("Fonti consultate: docs/esp32-hal.md, https://x.dev/y"));
  assert.ok(query.includes("sistema la HAL"));
});

test("buildReflectQueryForWindow: finestra senza testo utente → fallback coda precedente", () => {
  const messages = [
    { type: "user", text: "vecchio 1" },
    { type: "user", text: "vecchio 2" },
    { type: "assistant", content: [{ type: "text", text: "esito" }] }, // sig 2
  ];
  // fromSignificant=3: la finestra non ha testo utente → fallback sulla coda.
  const query = buildReflectQueryForWindow({ messages, fromSignificant: 3 });
  assert.equal(query, "vecchio 1\nvecchio 2");
});

test("buildReflectQueryForWindow: niente utente e niente fonti → null; cap a maxChars", () => {
  assert.equal(buildReflectQueryForWindow({ messages: [], fromSignificant: 0 }), null);
  assert.equal(
    buildReflectQueryForWindow({
      messages: [{ type: "assistant", content: [] }],
      fromSignificant: 0,
    }),
    null,
  );
  const query = buildReflectQueryForWindow({
    messages: [{ type: "user", text: "x".repeat(50) }],
    fromSignificant: 0,
    maxChars: 30,
  });
  assert.equal(query, "x".repeat(30), "oltre il budget resta la porzione più recente");
});