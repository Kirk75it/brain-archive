import { test } from "node:test";
import assert from "node:assert/strict";
import {
  freshInjectionState,
  planInjection,
  commitSearch,
  DEFAULT_INJECTION_LIMITS,
} from "../src/plugin/inject-state.ts";

test("plan: query null → skip senza consumare bound", () => {
  const s = freshInjectionState();
  assert.deepEqual(planInjection(s, null), { kind: "skip" });
  assert.equal(s.searches, 0);
});

test("miss → il turno successivo riprova (il vuoto non è un esito finale)", () => {
  const s = freshInjectionState();
  assert.deepEqual(planInjection(s, "q1"), { kind: "search", excludeIds: [] });
  commitSearch(s, "q1", null, []);
  assert.equal(s.text, null, "il miss non viene cacheato");
  // Stessa query: si riprova (il db potrebbe essere cambiato tra un turno e l'altro).
  assert.deepEqual(planInjection(s, "q1"), { kind: "search", excludeIds: [] });
  commitSearch(s, "q1", "TESTO", ["m1"]);
  assert.equal(s.text, "TESTO");
  assert.deepEqual([...s.injectedIds], ["m1"]);
  assert.equal(s.updates, 0, "la prima hit è iniezione, non aggiornamento");
});

test("hit cacheata e query invariata → push-cached (prefisso stabile, nessuna ricerca)", () => {
  const s = freshInjectionState();
  commitSearch(s, "q1", "TESTO", ["m1"]);
  assert.deepEqual(planInjection(s, "q1"), { kind: "push-cached" });
  assert.equal(s.searches, 1, "nessuna nuova ricerca a query invariata");
});

test("cambio topic → search con excludeIds dei già iniettati; bound maxUpdates", () => {
  const s = freshInjectionState();
  commitSearch(s, "q1", "T1", ["m1"]);
  assert.deepEqual(planInjection(s, "q2"), { kind: "search", excludeIds: ["m1"] });
  commitSearch(s, "q2", "T2", ["m2"]);
  assert.equal(s.text, "T2", "la hit aggiornata sostituisce il testo cacheato");
  assert.equal(s.updates, 1);
  assert.deepEqual([...s.injectedIds].sort(), ["m1", "m2"]);
  const limits = { maxSearches: 10, maxUpdates: 1 };
  assert.deepEqual(planInjection(s, "q3", limits), { kind: "push-cached" }, "bound updates esaurito");
  assert.equal(s.searches, 2, "a bound esaurito non si cerca più");
});

test("maxSearches esauriti senza hit → skip (rinuncia onesta, non retry infinito)", () => {
  const s = freshInjectionState();
  const limits = { maxSearches: 2, maxUpdates: 2 };
  commitSearch(s, "q", null, []);
  assert.deepEqual(planInjection(s, "q", limits), { kind: "search", excludeIds: [] });
  commitSearch(s, "q", null, []);
  assert.deepEqual(planInjection(s, "q", limits), { kind: "skip" });
  assert.equal(s.searches, 2);
});

test("limiti di default: 8 ricerche, 2 aggiornamenti", () => {
  assert.deepEqual(DEFAULT_INJECTION_LIMITS, { maxSearches: 8, maxUpdates: 2 });
});