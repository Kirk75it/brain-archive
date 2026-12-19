import type { Provenance } from "../src/core/types.ts";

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