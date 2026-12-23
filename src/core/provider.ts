/**
 * brain-archive — livello provider (host-agnostic).
 *
 * Il core non conosce alcun host specifico: riceve un `LlmProvider`. Due
 * implementazioni di riferimento:
 * - `hostProvider(fn)`: l'integrazione (es. plugin OpenCode) inietta il
 *   modello host — zero configurazione, nessun secondo server;
 * - `createOpenAiCompatProvider(cfg)`: endpoint OpenAI-compatible generico
 *   (Loom su NPU, llama.cpp server, OpenAI, …) — usabile autonomamente dalla
 *   CLI tramite `~/.brain/config.json`.
 *
 * Risoluzione (piano, sezione "Livello provider"): provider esplicito →
 * config → modello host → errore con guida. CLI e plugin shareano lo stesso core.
 */
import type { BrainConfig } from "./config.ts";

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LlmProvider {
  /** Identificatore del provider (finisce in `runs.provider` e nella provenienza). */
  readonly name: string;
  /** Nome del modello, se noto (finisce in `runs.model`). */
  readonly model?: string;
  complete(messages: LlmMessage[], opts?: LlmOptions): Promise<string>;
}

export interface OpenAiCompatConfig {
  /** Base URL dell'API (es. `http://localhost:8000/v1`); viene aggiunto `/chat/completions`. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Iniettabile nei test (default: `fetch` globale). */
  fetchImpl?: typeof fetch;
}

/** Errore di provider che trasporta l'output grezzo: la diagnostica
 *  (reflect/consolidate) può salvarlo su file temporaneo locale — mai su DB
 *  o log. */
export interface RawOutputError extends Error {
  rawOutput?: string;
}

/** Estrae l'output grezzo da un errore, se presente (vedi RawOutputError). */
export function rawOutputOf(err: unknown): string | undefined {
  return err instanceof Error && typeof (err as RawOutputError).rawOutput === "string"
    ? (err as RawOutputError).rawOutput
    : undefined;
}

/**
 * Provider OpenAI-compatible (Chat Completions). Nessuna dipendenza: usa
 * `fetch` (iniettabile per i test deterministici). Errori espliciti con
 * snippet del body: un errore del provider non deve mai diventare una
 * scrittura silenziosa.
 */
export function createOpenAiCompatProvider(cfg: OpenAiCompatConfig): LlmProvider {
  if (!cfg.baseUrl || !cfg.model) {
    throw new Error("openai-compat: baseUrl e model sono obbligatori");
  }
  const doFetch = cfg.fetchImpl ?? fetch;
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  return {
    name: `openai-compat:${cfg.model}`,
    model: cfg.model,
    async complete(messages: LlmMessage[], opts: LlmOptions = {}): Promise<string> {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (cfg.apiKey) headers["authorization"] = `Bearer ${cfg.apiKey}`;
      const body = JSON.stringify({
        model: opts.model ?? cfg.model,
        messages,
        ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
        ...(opts.maxTokens != null ? { max_tokens: opts.maxTokens } : {}),
      });
      const res = await doFetch(url, {
        method: "POST",
        headers,
        body,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(
          `openai-compat: HTTP ${res.status} da ${url}: ${snippet(text)}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`openai-compat: risposta non-JSON da ${url}: ${snippet(text)}`);
      }
      const choice = (parsed as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> })
        .choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== "string") {
        throw new Error(`openai-compat: formato risposta inatteso: ${snippet(text)}`);
      }
      if (choice?.finish_reason === "length") {
        // Troncamento (es. default max_tokens=4096 di FastFlowLM, r148): il testo
        // è un JSON incompleto che extractJsonObject rigetterebbe — fallire
        // esplicitamente, portando il grezzo nell'errore per la diagnostica.
        const err = new Error(
          `openai-compat: output troncato dal server (finish_reason="length", max_tokens=${opts.maxTokens ?? "non richiesto"}): JSON incompleto, non parsabile`,
        ) as RawOutputError;
        err.rawOutput = content;
        throw err;
      }
      return content;
    },
  };
}

function snippet(text: string, max = 200): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/**
 * Avvolge una funzione di completamento dell'host corrente in un `LlmProvider`.
 * È il punto di iniezione per l'integrazione (plugin): il core non importa
 * alcun SDK host.
 */
export function hostProvider(
  complete: (messages: LlmMessage[], opts?: LlmOptions) => Promise<string>,
  name = "host",
  model?: string,
): LlmProvider {
  return { name, ...(model != null ? { model } : {}), complete };
}

export interface ProviderChoice {
  provider: LlmProvider;
  /** Da dove è arrivato il provider: esplicito, config o host. */
  source: "explicit" | "config" | "host";
}

const RESOLUTION_GUIDE = [
  "Nessun provider LLM disponibile. Opzioni:",
  '1. Configura un provider OpenAI-compatible in ~/.brain/config.json:',
  '   { "provider": { "type": "openai-compat", "baseUrl": "http://localhost:8000/v1", "model": "..." } }',
  "2. Inietta il modello host dall'integrazione: resolveProvider({ host: hostProvider(fn) }).",
  "3. Passa un provider esplicito: resolveProvider({ explicit: unProvider }).",
].join("\n");

/**
 * Risolve il provider da usare: esplicito → config (openai-compat) → host.
 * Se nessuno dei tre è disponibile, errore con guida (il chiamante CLI lo
 * mostra all'utente; il plugin host passa quasi sempre `host` o `explicit`).
 */
export function resolveProvider(opts: {
  explicit?: LlmProvider;
  config?: BrainConfig | null;
  host?: LlmProvider;
}): ProviderChoice {
  if (opts.explicit) return { provider: opts.explicit, source: "explicit" };
  const cfgProvider = opts.config?.provider;
  if (cfgProvider) {
    if (cfgProvider.type !== "openai-compat") {
      throw new Error(`provider: tipo di config non supportato: ${cfgProvider.type}`);
    }
    return {
      provider: createOpenAiCompatProvider({
        baseUrl: cfgProvider.baseUrl,
        apiKey: cfgProvider.apiKey,
        model: cfgProvider.model,
      }),
      source: "config",
    };
  }
  if (opts.host) return { provider: opts.host, source: "host" };
  throw new Error(RESOLUTION_GUIDE);
}