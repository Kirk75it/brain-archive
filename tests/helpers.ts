import type { Provenance } from "../src/core/types.ts";
import type { LlmMessage, LlmOptions, LlmProvider } from "../src/core/provider.ts";

let n = 0;

/** Provenienza standard per i test (sessionId univoco per chiamata). */
export function prov(overrides: Partial<Provenance> = {}): Provenance {
  n += 1;
  return {
    sessionId: `sess-${n}`,
    sourceRefs: [`sess-${n}:msg-1`],
    mode: "manual",
    provider: "host",
    capturedAt: Date.now(),
    ...overrides,
  };
}

/**
 * Provider finto deterministico: restituisce le voci dello script in ordine.
 * Una voce `Error` viene lanciata (test del percorso provider-ko); script
 * esaurito → errore esplicito (nessuna risposta magica).
 */
export class FakeProvider implements LlmProvider {
  readonly name: string;
  /** Una entry per chiamata: le messaggi ricevuti (per asserzioni sul prompt). */
  readonly calls: LlmMessage[][] = [];
  private readonly script: Array<string | Error>;
  private idx = 0;

  constructor(script: Array<string | Error>, name = "fake") {
    this.script = script;
    this.name = name;
  }

  async complete(messages: LlmMessage[], _opts?: LlmOptions): Promise<string> {
    this.calls.push(messages);
    const item = this.script[this.idx];
    this.idx += 1;
    if (item === undefined) {
      throw new Error("FakeProvider: response script esaurito");
    }
    if (item instanceof Error) throw item;
    return item;
  }
}