/**
 * brain-archive — integrazione OpenCode (Fase 3).
 *
 * Quattro superfici, tutte sottili sopra il core:
 *
 * 1. **Iniezione** (hook `context`): il topic della sessione (primo messaggio
 *    utente + i due più recenti) diventa query di retrieval e il sottografo
 *    associativo viene pushato nei system part. Un miss non blocca le ricerche
 *    successive (retry con bound); al cambio di topic il testo si aggiorna
 *    escludendo le memorie già iniettate. Il testo cacheato tiene il prefisso
 *    del prompt stabile tra le chiamate (prompt-cache del provider).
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
import { buildInjectionText, buildTopicQuery } from "./inject.ts";
import {
  commitSearch,
  freshInjectionState,
  planInjection,
  type InjectionLimits,
  type InjectionSessionState,
} from "./inject-state.ts";
import { createReflectTrigger } from "./reflect-trigger.ts";
import { resolveOptions, type BrainPluginOptions } from "./options.ts";
import { createBrainTools } from "./tools.ts";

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

  // Iniezione del sottografo: macchina a stati per sessione (inject-state.ts).
  // Un miss NON è un esito finale: la ricerca si riprova (con bound) finché il
  // topic della sessione produce hit; al cambio di topic il testo si aggiorna
  // escludendo le memorie già iniettate (nessuna duplicazione nel contesto).
  const injectionStates = new Map<string, InjectionSessionState>();
  if (options.autoInject) {
    const limits: InjectionLimits = {
      maxSearches: options.injectionMaxSearches,
      maxUpdates: options.injectionMaxUpdates,
    };
    const reg = await ctx.session.hook("context", async (input) => {
      const ref = captureModelRef(input.model);
      if (ref) currentModel.ref = ref;
      let state = injectionStates.get(input.sessionID);
      if (!state) {
        if (injectionStates.size >= MAX_INJECTION_STATES) {
          const oldest = injectionStates.keys().next();
          if (!oldest.done) injectionStates.delete(oldest.value);
        }
        state = freshInjectionState();
        injectionStates.set(input.sessionID, state);
      }
      const query = buildTopicQuery(input.messages);
      if (!query) return; // Nessun messaggio utente: la chiamata non consuma tentativi.
      const action = planInjection(state, query, limits);
      if (action.kind === "skip") return;
      if (action.kind === "push-cached") {
        input.system.push({ type: "text", text: state.text! });
        return;
      }
      const result = buildInjectionText({
        db,
        query,
        project,
        budgetTokens: options.budgetTokens,
        excludeIds: action.excludeIds,
      });
      commitSearch(state, query, result?.text ?? null, result?.ids ?? []);
      if (result) input.system.push({ type: "text", text: result.text });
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