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
 *    all'ultimo pass riuscito.
 *
 * Il delta e il progresso della riflessione sono **persistiti** nel db
 * (`reflect_checkpoints`, gestito da `reflect()` con la stessa transazione
 * delle scritture): al riavvio del plugin la sessione riparte dal checkpoint,
 * senza rielaborare il transcript integrale e senza duplicare memorie.
 *
 * Ogni pass manda al modello:
 * - solo i messaggi nuovi dall'ultimo checkpoint (più una coda di contesto
 *   recente, `contextMessages` messaggi significativi precedenti); in
 *   troncatura (100k) il checkpoint si ferma alla prima sezione presentata
 *   (D24: mai avanzare oltre i contenuti effettivamente presentati);
 * - il sottografo associativo recuperato con FTS5+grafo dalla query della
 *   finestra recente + le fonti degli estratti pending (criticità 2: il
 *   transcript iniziale non domina il retrieval; anche conoscenze vecchie o di
 *   altri progetti — il progetto è boost soft, mai esclusione);
 * - gli estratti acquisiti dai tool non ancora assimilati (`acquisitions`).
 *
 * Logica pura: db, provider, clock e lettura contesto sono iniettabili.
 */
import {
  getReflectCheckpoint,
  listPendingAcquisitions,
  reflect,
  type BrainDb,
  type LlmProvider,
} from "../core/index.ts";
import { buildReflectQueryForWindow, flattenWindow } from "./transcript.ts";

export interface ReflectTriggerDeps {
  db: BrainDb;
  provider: LlmProvider;
  /** Scope di progetto delle memorie prodotte; `null` → globale. */
  project: string | null;
  /** Intervallo minimo (ms) tra due riflessioni della stessa sessione. */
  throttleMs: number;
  /** Messaggi persistiti della sessione (forma `SessionMessageInfo`). */
  getContext: (sessionID: string) => Promise<readonly unknown[]>;
  /** Parametri del retrieval associativo pre-riflessione (default: 8 seed, 2 hop, 2000 token). */
  retrieval?: { maxSeeds?: number; maxHops?: number; budgetTokens?: number };
  /** Includi gli estratti acquisiti dai tool non ancora assimilati (default true). */
  acquisitions?: boolean;
  /** Messaggi significativi precedenti da tenere come coda di contesto (default 20). */
  contextMessages?: number;
  /** Clock iniettabile (default `Date.now`). */
  now?: () => number;
  /** Log iniettabile (default: nessun output — i run sono nel db). */
  log?: (message: string, detail?: unknown) => void;
  /** Quante sessioni tracciare prima di scartare le più vecchie (default 500). */
  maxStates?: number;
}

export interface SessionReflectState {
  /** Messaggi significativi già riflessi (delta; init dal checkpoint persistito). */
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
const DEFAULT_CONTEXT_MESSAGES = 20;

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
      // Il delta riparte dal checkpoint PERSISTITO, non da zero: dopo un
      // riavvio del plugin la stessa sessione non viene riflettuta daccapo.
      const checkpoint = getReflectCheckpoint(deps.db, sessionID);
      state = { lastReflectedCount: checkpoint.processedCount, lastReflectAt: 0, inFlight: false };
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
      // Contatore totale dei messaggi significativi (la finestra non lo cambia).
      const probe = flattenWindow(messages, 0);
      if (probe.messageCount <= state.lastReflectedCount) return;
      // Finestra incrementale (fix D24): TUTTI i messaggi nuovi dall'ultimo
      // checkpoint, preceduti da una coda di contesto limitata. `from` si
      // calcola dal checkpoint PERSISTITO, non dal totale: altrimenti i
      // messaggi fra checkpoint e coda non sarebbero mai presentati ma il
      // checkpoint avanzerebbe oltre loro (perdita silenziosa).
      const contextMessages = deps.contextMessages ?? DEFAULT_CONTEXT_MESSAGES;
      const from = Math.max(0, state.lastReflectedCount - contextMessages);
      const { transcript, truncated, presentedFrom } = flattenWindow(messages, from);
      if (!transcript.trim()) return;

      // Checkpoint onesto (fix D24): non deve avanzare oltre i contenuti
      // effettivamente presentati e consolidati — con la troncatura a 100k
      // si ferma alla prima sezione integralmente presentata (`presentedFrom`).
      const reflectedCount = truncated ? presentedFrom : probe.messageCount;

      // Query di retrieval (criticità 2): primarily la finestra nuova + le
      // fonti degli estratti pending (contenuti documentali dello stesso
      // intervallo); contesto precedente limitato solo come fallback.
      // L'inizio della sessione non deve dominare il retrieval di sessioni
      // lunghe cambiate di argomento.
      const acquisitionRefs =
        deps.acquisitions !== false
          ? listPendingAcquisitions(deps.db, sessionID, 0).flatMap((a) =>
              a.sources.length > 0 ? a.sources.map((s) => s.sourceRef) : [a.sourceRef],
            )
          : [];
      const query = buildReflectQueryForWindow({
        messages,
        fromSignificant: from,
        acquisitionRefs,
      });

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
          ...(query ? { query } : {}),
          ...(deps.retrieval ? { retrieval: deps.retrieval } : {}),
          acquisitions: deps.acquisitions !== false,
          checkpointProcessedCount: reflectedCount,
        });
        // Il contatore avanza solo a successo (e `reflect()` persiste il
        // checkpoint nella stessa transazione delle scritture): un pass
        // fallito riprova oltre il throttle senza perdere i messaggi.
        state.lastReflectedCount = reflectedCount;
        const extra =
          (result.retrievedMemories > 0 ? `, ${result.retrievedMemories} memorie recuperate` : "") +
          (result.acquisitionsProcessed > 0
            ? `, ${result.acquisitionsProcessed} estratti assimilati`
            : "");
        deps.log?.(
          `brain-archive: riflessi ${result.stats.memoriesCreated} memorie, ` +
            `${result.stats.edgesProposed} archi proposti, ${result.stats.aliasesAdded} alias` +
            extra,
        );
      } catch (err) {
        deps.log?.("brain-archive: riflessione fallita (il run è registrato nel db)", err);
      } finally {
        state.inFlight = false;
      }
    },
  };
}