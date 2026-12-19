/**
 * brain-archive — bridge verso il modello host (plugin OpenCode).
 *
 * Il core non conosce alcun host: riceve un `LlmProvider`. Qui l'integrazione
 * costruisce il provider dal contesto OpenCode (`ctx.experimental.generate`),
 * così riflessione e consolidamento usano lo stesso modello della sessione,
 * senza secondo server né chiavi configurate a mano.
 */
import type { LlmMessage, LlmProvider } from "../core/index.ts";

/** Sottoinsieme di `ExperimentalGenerateApi` che il bridge consuma (testabile con fake). */
export interface HostGenerate {
  text(
    input: { prompt: string; model?: { id: string; providerID: string } | null },
  ): Promise<{ text: string }>;
}

/** Riferimento modello catturato best-effort dall'hook `context` (`Model.Ref`). */
export interface HostModelRef {
  id: string;
  providerID: string;
}

/**
 * Cattura il modello in modo difensivo: la forma arriva dal runtime host, non
 * dalla typesystem — se non somiglia a `{id, providerID}` stringhe non vuote,
 * resta `undefined` e la generazione userà il default host.
 */
export function captureModelRef(value: unknown): HostModelRef | undefined {
  if (value == null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v["id"] === "string" && v["id"] && typeof v["providerID"] === "string" && v["providerID"]) {
    return { id: v["id"], providerID: v["providerID"] };
  }
  return undefined;
}

/**
 * Provider host: appiattisce i messaggi in un prompt (la generazione host è
 * stateless prompt→testo, senza ruoli) e delega a `generate.text`.
 *
 * `model` è un getter, non un valore fisso: l'operatore può cambiare modello
 * in qualsiasi momento e il run log deve registrare quello effettivamente
 * disponibile al momento della chiamata (coerente con la thunk `getModel`).
 */
export function createHostProvider(
  generate: HostGenerate,
  getModel?: () => HostModelRef | undefined,
): LlmProvider {
  return {
    name: "opencode-host",
    get model(): string | undefined {
      return getModel?.()?.id;
    },
    async complete(messages: LlmMessage[]): Promise<string> {
      const prompt = messages.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
      const model = getModel?.();
      const res = await generate.text({ prompt, ...(model ? { model } : {}) });
      if (res == null || typeof res.text !== "string") {
        throw new Error("opencode-host: la generazione host non ha restituito testo");
      }
      return res.text;
    },
  };
}