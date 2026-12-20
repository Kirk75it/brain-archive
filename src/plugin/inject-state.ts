/**
 * brain-archive — macchina a stati dell'iniezione (puramente testabile).
 *
 * Regole (protocollo §6 del piano di evoluzione):
 * - un risultato vuoto NON blocca le ricerche successive: il miss non viene
 *   cacheato come esito finale, la prossima chiamata con query valida riprova;
 * - le ricerche usano il contesto aggiornato della sessione (la query è
 *   costruita da primo + messaggi utente recenti — vedi inject.ts);
 * - i bound evitano ricerche ripetitive e costose (maxSearches, maxUpdates);
 * - al cambio di topic il retrieval si aggiorna, escludendo le memorie già
 *   iniettate: nessuna duplicazione incontrollata nel contesto.
 */

export interface InjectionLimits {
  /** Ricerche massime per sessione (miss inclusi). */
  maxSearches: number;
  /** Aggiornamenti massimi da cambio topic dopo la prima iniezione. */
  maxUpdates: number;
}

export const DEFAULT_INJECTION_LIMITS: InjectionLimits = { maxSearches: 8, maxUpdates: 2 };

export interface InjectionSessionState {
  /** Testo cacheato, pushato identico a ogni turno (prefisso stabile). `null` → nessuna iniezione. */
  text: string | null;
  /** Id già iniettati: le ricerche successive li escludono (anti-duplicazione). */
  injectedIds: Set<string>;
  /** Ricerche eseguite, miss inclusi. */
  searches: number;
  /** Aggiornamenti applicati dopo la prima iniezione. */
  updates: number;
  /** Query dell'ultima ricerca (rilevamento del cambio di topic). */
  lastQuery: string | null;
}

export function freshInjectionState(): InjectionSessionState {
  return { text: null, injectedIds: new Set(), searches: 0, updates: 0, lastQuery: null };
}

export type InjectionAction =
  | { kind: "skip" }
  | { kind: "push-cached" }
  | { kind: "search"; excludeIds: string[] };

/**
 * Decide cosa fare in questo turno.
 * - `query === null` (ancora nessun messaggio utente) → skip, senza consumare
 *   bound: la chiamata iniziale del plugin non è una ricerca persa.
 * - testo già iniettato e query invariata → push del testo cacheato (nessuna
 *   nuova ricerca: il prefisso resta stabile per la prompt-cache).
 * - query cambiata (topic) con bound rimasti → ricerca escludendo i già
 *   iniettati; bound esauriti → si tiene la versione cacheata.
 * - nessuna iniezione e bound esauriti → skip (rinuncia onesta, non infinito retry).
 */
export function planInjection(
  state: InjectionSessionState,
  query: string | null,
  limits: InjectionLimits = DEFAULT_INJECTION_LIMITS,
): InjectionAction {
  if (!query) return { kind: "skip" };
  if (state.text !== null) {
    if (query === state.lastQuery) return { kind: "push-cached" };
    if (state.searches >= limits.maxSearches || state.updates >= limits.maxUpdates) {
      return { kind: "push-cached" };
    }
    return { kind: "search", excludeIds: [...state.injectedIds] };
  }
  if (state.searches >= limits.maxSearches) return { kind: "skip" };
  return { kind: "search", excludeIds: [...state.injectedIds] };
}

/**
 * Registra l'esito di una ricerca. Un miss (`text === null`) non viene
 * cacheato: il turno successivo riprova (fino al bound). Una hit sostituisce
 * il testo cacheato: la prima è l'iniezione, le successive sono aggiornamenti
 * da cambio topic — la ricerca le aveva già escluse i già iniettati, quindi
 * il contesto non vede duplicati.
 */
export function commitSearch(
  state: InjectionSessionState,
  query: string | null,
  text: string | null,
  ids: readonly string[],
): void {
  state.searches += 1;
  state.lastQuery = query;
  if (text === null) return;
  if (state.text !== null) state.updates += 1;
  state.text = text;
  for (const id of ids) state.injectedIds.add(id);
}