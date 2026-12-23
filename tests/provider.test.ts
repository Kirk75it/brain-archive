import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOpenAiCompatProvider,
  hostProvider,
  rawOutputOf,
  resolveProvider,
} from "../src/core/provider.ts";
import { JSON_OUTPUT_MAX_TOKENS } from "../src/core/doctrine.ts";
import { loadConfig } from "../src/core/config.ts";

interface FakeFetchCall {
  url: string;
  init: RequestInit;
}

function fakeFetch(responder: (call: FakeFetchCall) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: FakeFetchCall[];
} {
  const calls: FakeFetchCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return responder(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("createOpenAiCompatProvider: richiesta Chat Completions corretta", async () => {
  const { fetchImpl, calls } = fakeFetch(() =>
    okResponse({ choices: [{ message: { content: "ciao" } }] }),
  );
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://localhost:8000/v1/",
    apiKey: "sk-test",
    model: "qwen4",
    fetchImpl,
  });
  assert.equal(provider.name, "openai-compat:qwen4");
  assert.equal(provider.model, "qwen4");
  const text = await provider.complete(
    [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ],
    { temperature: 0.2, maxTokens: 100 },
  );
  assert.equal(text, "ciao");
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  // trailing slash della baseUrl normalizzato
  assert.equal(call.url, "http://localhost:8000/v1/chat/completions");
  assert.equal(call.init.method, "POST");
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers["authorization"], "Bearer sk-test");
  const body = JSON.parse(String(call.init.body));
  assert.equal(body.model, "qwen4");
  assert.equal(body.temperature, 0.2);
  assert.equal(body.max_tokens, 100);
  assert.deepEqual(body.messages, [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
  ]);
});

test("createOpenAiCompatProvider: apiKey assente → nessun header authorization", async () => {
  const { fetchImpl, calls } = fakeFetch(() =>
    okResponse({ choices: [{ message: { content: "x" } }] }),
  );
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://h/v1",
    model: "m",
    fetchImpl,
  });
  await provider.complete([{ role: "user", content: "u" }]);
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers["authorization"], undefined);
});

test("createOpenAiCompatProvider: HTTP error → throw con status e snippet", async () => {
  const { fetchImpl } = fakeFetch(() => new Response("boom interno", { status: 500 }));
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://h/v1",
    model: "m",
    fetchImpl,
  });
  await assert.rejects(
    provider.complete([{ role: "user", content: "u" }]),
    /HTTP 500.*boom interno/s,
  );
});

test("createOpenAiCompatProvider: risposta non-JSON → throw", async () => {
  const { fetchImpl } = fakeFetch(() => new Response("<html>no</html>", { status: 200 }));
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://h/v1",
    model: "m",
    fetchImpl,
  });
  await assert.rejects(
    provider.complete([{ role: "user", content: "u" }]),
    /risposta non-JSON/,
  );
});

test("createOpenAiCompatProvider: formato inatteso (choices mancanti) → throw", async () => {
  const { fetchImpl } = fakeFetch(() => okResponse({ error: { message: "quota" } }));
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://h/v1",
    model: "m",
    fetchImpl,
  });
  await assert.rejects(
    provider.complete([{ role: "user", content: "u" }]),
    /formato risposta inatteso/,
  );
});

test("createOpenAiCompatProvider: finish_reason=length → errore esplicito con output grezzo (riproduce r148)", async () => {
  const truncated = '{"memories": [{"kind": "knowledge", "content": "frase troncata a metà della parol';
  const { fetchImpl } = fakeFetch(() =>
    okResponse({ choices: [{ finish_reason: "length", message: { content: truncated } }] }),
  );
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://h/v1",
    model: "m",
    fetchImpl,
  });
  await assert.rejects(
    () => provider.complete([{ role: "user", content: "u" }]),
    (err: unknown) => {
      assert.match(String(err), /output troncato dal server/);
      // La diagnostica (reflect/consolidate) recupera il grezzo dall'errore:
      // senza questo il percorso provider perderebbe il testo prima che
      // reflect.ts possa salvarlo.
      assert.equal(rawOutputOf(err), truncated);
      return true;
    },
  );
});

test("createOpenAiCompatProvider: max_tokens trasmesso quando maxTokens è impostato", async () => {
  const { fetchImpl, calls } = fakeFetch(() =>
    okResponse({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }),
  );
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://h/v1",
    model: "m",
    fetchImpl,
  });
  await provider.complete([{ role: "user", content: "u" }], { maxTokens: JSON_OUTPUT_MAX_TOKENS });
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.equal(body.max_tokens, JSON_OUTPUT_MAX_TOKENS);
});

test("createOpenAiCompatProvider: finish_reason=stop → output restituito senza errori", async () => {
  const { fetchImpl } = fakeFetch(() =>
    okResponse({ choices: [{ finish_reason: "stop", message: { content: '{"memories": []}' } }] }),
  );
  const provider = createOpenAiCompatProvider({
    baseUrl: "http://h/v1",
    model: "m",
    fetchImpl,
  });
  assert.equal(await provider.complete([{ role: "user", content: "u" }]), '{"memories": []}');
});

test("createOpenAiCompatProvider: baseUrl/model obbligatori", () => {
  assert.throws(
    () => createOpenAiCompatProvider({ baseUrl: "", model: "m" }),
    /baseUrl e model sono obbligatori/,
  );
  assert.throws(
    () => createOpenAiCompatProvider({ baseUrl: "http://h", model: "" }),
    /baseUrl e model sono obbligatori/,
  );
});

test("hostProvider: avvolge la funzione host", async () => {
  const provider = hostProvider(
    async (messages) => `host-dice:${messages.length}`,
    "host-test",
    "modello-x",
  );
  assert.equal(provider.name, "host-test");
  assert.equal(provider.model, "modello-x");
  assert.equal(await provider.complete([{ role: "user", content: "u" }]), "host-dice:1");
});

test("resolveProvider: priorità esplicito → config → host → guida", async () => {
  const explicit = hostProvider(async () => "e", "esplicito");
  const host = hostProvider(async () => "h", "host");
  const config = {
    provider: { type: "openai-compat" as const, baseUrl: "http://h/v1", model: "m" },
  };

  assert.equal(resolveProvider({ explicit, config, host }).source, "explicit");
  assert.equal(resolveProvider({ config, host }).source, "config");
  assert.equal(resolveProvider({ host }).source, "host");
  assert.throws(() => resolveProvider({}), /Nessun provider LLM disponibile/);
  // la guida contiene tutte le tre opzioni
  try {
    resolveProvider({});
  } catch (err) {
    const msg = (err as Error).message;
    assert.match(msg, /config\.json/);
    assert.match(msg, /openai-compat/);
    assert.match(msg, /hostProvider/);
  }
});

test("resolveProvider: tipo config non supportato → errore", () => {
  const cfg = { provider: { type: "altro", baseUrl: "http://h", model: "m" } };
  assert.throws(
    () => resolveProvider({ config: cfg as never }),
    /tipo di config non supportato: altro/,
  );
});

test("loadConfig: file assente → {}; JSON malformato → errore con path", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-cfg-"));
  assert.deepEqual(loadConfig(join(dir, "non-esiste.json")), {});
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{ rotto", "utf8");
  assert.throws(() => loadConfig(bad), new RegExp(`JSON non valido in ${bad.replace(/\\/g, "\\\\")}`));
});

test("loadConfig: forme invalide → errori espliciti", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-cfg-"));
  const write = (name: string, content: string): string => {
    const p = join(dir, name);
    writeFileSync(p, content, "utf8");
    return p;
  };
  assert.throws(() => loadConfig(write("arr.json", "[]")), /atteso un oggetto JSON/);
  assert.throws(
    () => loadConfig(write("p1.json", JSON.stringify({ provider: 42 }))),
    /provider deve essere un oggetto/,
  );
  assert.throws(
    () =>
      loadConfig(
        write("p2.json", JSON.stringify({ provider: { type: "x", baseUrl: "http://h", model: "m" } })),
      ),
    /provider\.type non supportato/,
  );
  assert.throws(
    () =>
      loadConfig(
        write("p3.json", JSON.stringify({ provider: { type: "openai-compat", model: "m" } })),
      ),
    /provider\.baseUrl mancante/,
  );
  assert.throws(
    () =>
      loadConfig(
        write("p4.json", JSON.stringify({ provider: { type: "openai-compat", baseUrl: "http://h" } })),
      ),
    /provider\.model mancante/,
  );
  assert.throws(
    () => loadConfig(write("p5.json", JSON.stringify({ budgetTokens: "tanti" }))),
    /budgetTokens deve essere un numero/,
  );
  assert.throws(
    () => loadConfig(write("p6.json", JSON.stringify({ dbPath: 7 }))),
    /dbPath deve essere una stringa/,
  );
  // forma valida → passante
  const ok = loadConfig(
    write(
      "ok.json",
      JSON.stringify({
        provider: { type: "openai-compat", baseUrl: "http://h/v1", apiKey: "k", model: "m" },
        dbPath: "~/.brain/x.db",
        budgetTokens: 1500,
      }),
    ),
  );
  assert.equal(ok.provider?.apiKey, "k");
  assert.equal(ok.budgetTokens, 1500);
});