/**
 * brain-archive — integrazione OpenCode (Fase 3).
 *
 * Quattro superfici, tutte sottili sopra il core:
 *
 * 1. **Iniezione** (hook `context`): al primo turno il messaggio utente diventa
 *    query di retrieval e il sottografo associativo viene pushato nei system
 *    part. Il testo è calcolato una volta per sessione e cacheato: il prefisso
 *    del prompt resta stabile tra le chiamate (prompt-cache del provider).
 * 2. **Riflessione automatica** (hook `experimental.idle`): a sessione idle,
 *    con throttle e delta messaggi persistito (`reflect_checkpoints`), il
 *    transcript nuovo + retrieval associativo + estratti acquisiti diventano
 *    memorie via `reflect()` — validate-then-write, archi `proposed`,
 *    classificazione d'uso dei contenuti con prove (`acquired_usage`, D22).
 * 3. **Tool** (`brain_search` / `brain_get` / `brain_link`): retrieval e
 *    proposta archi on-demand, per l'agente e per l'operatore.
 * 4. **Acquisizione selettiva** (hook `tool.execute.after`): gli estratti
 *    documentali dei tool delle categorie attive (D21) finiscono in
 *    `acquired_content` con dedup globale per hash e provenienza per fonte
 *    (`acquired_source`, D19), limite di dimensione e filtro segreti;
 *    `edit`/`write` marcano le fonti lette come applicate (D16).
 *
 * Provider: `resolveProvider({config, host})` — la config `~/.brain/config.json`
 * (openai-compat) ha la priorità; senza config si usa il modello host tramite
 * `ctx.experimental.generate.text` (zero chiavi, zero secondo server).
 *
 * Privacy (cosa resta locale, cosa va al modello, come disattivare): vedi il
 * README «Privacy e provider».
 *
 * Tutto ciò che il plugin fa con il modello o col db passa da moduli puri
 * testabili; qui c'è solo il cablaggio sul `Plugin.Context` reale.
 */
import { Plugin } from "@opencode/plugin";
import { loadConfig, openBrain, resolveProvider, type BrainConfig } from "../core/index.ts";
import { createCaptureHook } from "./capture.ts";
import { captureModelRef, createHostProvider, type HostModelRef } from "./host.ts";
import { buildInjectionText } from "./inject.ts";
import { createReflectTrigger } from "./reflect-trigger.ts";
import { resolveOptions, type BrainPluginOptions } from "./options.ts";
import { createBrainTools } from "./tools.ts";
import { extractFirstUserText } from "./transcript.ts";

/** Quante sessioni tracciare per l'iniezione prima di scartare le più vecchie. */
const MAX_INJECTION_STATES = 500;

export interface BrainWiring {
  dispose(): Promise<void>;
}

/** Log di default: solo errori, sempre prefissati (i run ok sono nel db). */
function defaultLog(message: string, detail?: unknown): void {
  if (detail === undefined) {
    console.error(message);
  } else {
    console.error(`${message}: ${detail instanceof Error ? detail.message : String(detail)}`);
  }
}

/**
 * Cablaggio completo su un `Plugin.Context` OpenCode. Estratto dal `setup`
 * per poter essere testato con un ctx fake parziale (tests/plugin-setup.test.ts).
 * `deps.config` sostituisce `loadConfig()` nei test (ermeticità: la config
 * reale dell'operatore non deve influenzare il wiring atteso).
 */
export async function wireBrain(
  ctx: Plugin.Context,
  deps: { config?: BrainConfig } = {},
): Promise<BrainWiring> {
  const config = deps.config ?? loadConfig();
  const options = resolveOptions((ctx.options ?? {}) as BrainPluginOptions, config);
  const project = options.project ?? ctx.location.project.canonical;
  const db = openBrain(options.dbPath);
  const registrations: Array<{ dispose(): Promise<void> }> = [];

  // Provider: config esplicita (openai-compat) → modello host. Il riferimento
  // modello è catturato best-effort dall'hook context (per il run log).
  const currentModel: { ref: HostModelRef | undefined } = { ref: undefined };
  const hostProvider = createHostProvider(ctx.experimental.generate, () => currentModel.ref);
  const { provider } = resolveProvider({ config, host: hostProvider });

  // Tool: brain_search / brain_get / brain_link.
  const tools = createBrainTools({ db, project, budgetTokens: options.budgetTokens });
  const toolReg = await ctx.tool.transform((editor) => {
    for (const tool of tools) editor.add(tool);
  });
  registrations.push(toolReg);

  // Acquisizione selettiva dei contenuti dei tool (hook reale execute.after).
  if (options.autoCapture) {
    const capture = createCaptureHook({
      db,
      tools: options.captureTools,
      maxChars: options.captureMaxChars,
      categories: options.captureCategories,
      log: defaultLog,
    });
    const capReg = await ctx.tool.hook("execute.after", (input) => {
      capture.onToolAfter(input); // sincrono e mai-throw: non rallenta i tool host
    });
    registrations.push(capReg);
  }

  // Iniezione del sottografo: una volta per sessione, testo cacheato.
  const injectionStates = new Map<string, string | null>();
  if (options.autoInject) {
    const reg = await ctx.session.hook("context", async (input) => {
      const ref = captureModelRef(input.model);
      if (ref) currentModel.ref = ref;
      const cached = injectionStates.get(input.sessionID);
      if (cached !== undefined) {
        if (cached) input.system.push({ type: "text", text: cached });
        return;
      }
      const query = extractFirstUserText(input.messages);
      if (!query) return; // Nessun messaggio utente (chiamata iniziale): riprova alla prossima, senza cacheare.
      const text = buildInjectionText({
        db,
        query,
        project,
        budgetTokens: options.budgetTokens,
      });
      if (injectionStates.size >= MAX_INJECTION_STATES) {
        const oldest = injectionStates.keys().next();
        if (!oldest.done) injectionStates.delete(oldest.value);
      }
      injectionStates.set(input.sessionID, text);
      if (text) input.system.push({ type: "text", text });
    });
    registrations.push(reg);
  }

  // Riflessione automatica a idle: delta persistito, retrieval associativo
  // (progetto = boost soft) e assimilazione degli estratti acquisiti.
  const trigger = createReflectTrigger({
    db,
    provider,
    project,
    throttleMs: options.reflectThrottleMs,
    retrieval: {
      maxSeeds: options.reflectMaxSeeds,
      maxHops: options.reflectMaxHops,
      budgetTokens: options.reflectBudgetTokens,
    },
    getContext: (sessionID) => ctx.session.context({ sessionID }),
    log: defaultLog,
  });
  if (options.autoReflect) {
    const reg = await ctx.session.hook("experimental.idle", (input) => {
      // Fire-and-forget: l'idle non deve mai aspettare la riflessione.
      void trigger.onIdle(input.sessionID).catch((err) => {
        defaultLog("brain-archive: errore inatteso nella riflessione", err);
      });
    });
    registrations.push(reg);
  }

  return {
    async dispose(): Promise<void> {
      for (const reg of registrations) {
        try {
          await reg.dispose();
        } catch {
          // Best effort: un dispose fallito non deve bloccare gli altri.
        }
      }
      db.close();
    },
  };
}

const plugin = Plugin.define({
  id: "brain-archive",
  async setup(ctx) {
    const wiring = await wireBrain(ctx);
    return () => wiring.dispose();
  },
});

export default plugin;