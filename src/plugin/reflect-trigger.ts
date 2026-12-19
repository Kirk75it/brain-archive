/**
 * brain-archive —trigger di riflessione automatica a sessione idle.
 *
 * OpenCode notifica l'idle con l'hook `experimental.idle` (gira quando la
 * sessione ha finito il lavoro modello e non ha input pendenti; NON gira dopo
 * interruzioni, fallimenti o lavoro di sola controllo). Qui la riflessione è
 * fire-and-forget con tre guardie, perché il trigger può arrivare spesso:
 *
 * 1. `inFlight` — una sola riflessione per sessione alla volta;
 * 2. throttle temporale — min `reflectThrottleMs` tra un pass e l'altro
 *    (anche in caso di fallimento: un provider rotto non deve martellare);
 * 3. delta messaggi — si riflette solo se ci sono messaggi nuovi rispetto
 *    all'ultimo pass riuscito (contatore persistito in memoria, non nel db:
 *    al restart della sessione si riparte puliti, il transcript è ricompleto).
 *
 * Logica pura: db, provider, clock e lettura contesto sono iniettabili.
 */
import { reflect, type BrainDb, type LlmProvider } from "../core/index.ts";
import { flattenTranscript } from "./transcript.ts";

export interface ReflectTriggerDeps {
  db: BrainDb;
  provider: LlmProvider;
  /** Scope di progetto delle memorie prodotte; `null` → globale. */
  project: string | null;
  /** Intervallo minimo (ms) tra due riflessioni della stessa sessione. */
  throttleMs: number;
  /** Messaggi persistiti della sessione (forma `SessionMessageInfo`). */
  getContext: (sessionID: string) => Promise<readonly unknown[]>;
  /** Clock iniettabile (default `Date.now`). */
  now?: () => number;
  /** Log iniettabile (default: nessun output — i run sono nel db). */
  log?: (message: string, detail?: unknown) => void;
  /** Quante sessioni tracciare prima di scartare le più vecchie (default 500). */
  maxStates?: number;
}

export interface SessionReflectState {
  /** Messaggi significativi già riflessi (per il delta). */
  lastReflectedCount: number;
  /** Timestamp dell'ultimo pass avviato (successo o fallito). */
  lastReflectAt: number;
  inFlight: boolean;
}

export interface ReflectTrigger {
  readonly states: Map<string, SessionReflectState>;
  /** Chiamato dall'hook idle. Non rigetta mai: gli errori finiscono nel log. */
  onIdle(sessionID: string): Promise<void>;
}

const DEFAULT_MAX_STATES = 500;

export function createReflectTrigger(deps: ReflectTriggerDeps): ReflectTrigger {
  const states = new Map<string, SessionReflectState>();
  const now = deps.now ?? (() => Date.now());
  const maxStates = deps.maxStates ?? DEFAULT_MAX_STATES;

  function stateFor(sessionID: string): SessionReflectState {
    let state = states.get(sessionID);
    if (!state) {
      if (states.size >= maxStates) {
        // Map itera in ordine di inserimento: la prima chiave è la più vecchia.
        const oldest = states.keys().next();
        if (!oldest.done) states.delete(oldest.value);
      }
      state = { lastReflectedCount: 0, lastReflectAt: 0, inFlight: false };
      states.set(sessionID, state);
    }
    return state;
  }

  return {
    states,
    async onIdle(sessionID: string): Promise<void> {
      const state = stateFor(sessionID);
      if (state.inFlight) return;
      if (now() - state.lastReflectAt < deps.throttleMs) return;

      let messages: readonly unknown[];
      try {
        messages = await deps.getContext(sessionID);
      } catch (err) {
        deps.log?.("brain-archive: lettura contesto sessione fallita", err);
        return;
      }
      const { transcript, messageCount } = flattenTranscript(messages);
      if (messageCount <= state.lastReflectedCount) return;
      if (!transcript.trim()) return;

      // Il throttle vale anche in caso di fallimento: si riprova al prossimo
      // idle oltre la finestra, mai a ripetizione su un provider rotto.
      state.inFlight = true;
      state.lastReflectAt = now();
      try {
        const result = await reflect(deps.db, deps.provider, {
          sessionId: sessionID,
          transcript,
          ...(deps.project ? { project: deps.project } : {}),
          mode: "auto",
        });
        // Il contatore avanza solo a successo: un pass fallito riprova (oltre
        // il throttle) sullo stesso transcript, senza perdere i messaggi.
        state.lastReflectedCount = messageCount;
        deps.log?.(
          `brain-archive: riflessi ${result.stats.memoriesCreated} memorie, ` +
            `${result.stats.edgesProposed} archi proposti, ${result.stats.aliasesAdded} alias`,
        );
      } catch (err) {
        deps.log?.("brain-archive: riflessione fallita (il run è registrato nel db)", err);
      } finally {
        state.inFlight = false;
      }
    },
  };
}