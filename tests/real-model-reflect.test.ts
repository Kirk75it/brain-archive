/**
 * Test con il modello REALE configurato (Loom via API OpenAI-compatible):
 * verifica che l'estrazione dottrina-v5 funzioni con un LLM vero — NON
 * simula il modello (spec §6). Gated: se il provider non è raggiungibile il
 * test viene SALVATO con skip esplicito (mai fallito in silenzio, mai
 * simulato). Override: BRAIN_REAL_MODEL_BASE_URL, BRAIN_REAL_MODEL,
 * BRAIN_REAL_SKIP=1.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openBrain } from "../src/core/schema.ts";
import { createOpenAiCompatProvider } from "../src/core/provider.ts";
import { reflect } from "../src/core/reflect.ts";
import { getMemory, listEdges, listRuns } from "../src/core/index.ts";

const BASE_URL = process.env["BRAIN_REAL_MODEL_BASE_URL"] ?? "http://127.0.0.1:13305/v1";
const MODEL = process.env["BRAIN_REAL_MODEL"] ?? "Qwen4-35B-A3B-UD-Q4_K_XL-Loom";
const SKIP_FORZATO = process.env["BRAIN_REAL_SKIP"] === "1";

// Transcript con materiale esplicitamente v5: osservazione, errore con
// causa/lezione, congettura, contraddizione, domanda aperta — e NESSUNA
// conferma esplicita di un fatto con prova: nessun `verified` è lecito.
const TRANSCRIPT = [
  "user: misuro il decode di Qwen4-35B su Strix Halo: 52 tok/s con la cache KV abilitata, 31 tok/s senza",
  "assistant: osservazione: la cache KV più che raddoppia il throughput di decode su Strix Halo",
  "user: nota per l'archivio: il primo tentativo di benchmark era fallito; causa: variabile d'ambiente HSA_OVERRIDE_GFX_VERSION mancante; lezione: verificare l'ambiente prima di misurare",
  "assistant: congettura: il collo di bottiglia del decode senza cache KV potrebbe essere il bandwidth di memoria, non il compute",
  "user: questo contraddice la memoria precedente «il decode di Qwen4 è compute-bound su Strix Halo»",
  "assistant: domanda aperta: servono profili dei kernel per distinguere compute-bound da bandwidth-bound",
].join("\n");

// Raggiungibilità: /v1/models con timeout corto; irraggiungibile → skip onesto.
async function providerReachable(): Promise<boolean> {
  if (SKIP_FORZATO) return false;
  try {
    const res = await fetch(`${BASE_URL}/models`, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

const reachable = await providerReachable();

test(
  "modello reale: riflessione dottrina v5 — invarianti epistemiche (Loom, nessuna simulazione)",
  { skip: reachable ? false : `modello reale non raggiungibile su ${BASE_URL} — test saltato, nessuna simulazione` },
  async () => {
    const db = openBrain();
    const provider = createOpenAiCompatProvider({ baseUrl: BASE_URL, model: MODEL });
    const result = await reflect(db, provider, {
      sessionId: "real-model-1",
      transcript: TRANSCRIPT,
      mode: "auto",
      project: "brainstorming",
    });

    // 1. Il run è tracciato nel run log.
    assert.ok(result.runIds.length >= 1);
    assert.ok(listRuns(db).some((r) => r.outcome === "ok"), "run ok nel run log");

    // 2. Il transcript ha materiale duraturo: almeno una memoria deve nascere.
    assert.ok(result.memories.length >= 1, "attesa almeno una memoria dal transcript v5");

    // 3. Invariante v4/v5: nessun `verified` senza conferma esplicita nel transcript.
    for (const m of result.memories) {
      assert.notEqual(
        m.epistemic,
        "verified",
        "verified senza conferma esplicita dell'utente = violazione della dottrina",
      );
    }

    // 4. Gli archi nascono proposed: il modello non si auto-certifica.
    for (const m of result.memories) {
      for (const e of listEdges(db, m.id)) {
        assert.equal(e.status, "proposed", `arco ${e.relation} su ${m.id}: deve restare proposed`);
      }
    }

    // 5. La provenienza è registrata su ogni memoria creata.
    for (const m of result.memories) {
      const p = getMemory(db, m.id)!.provenance;
      assert.equal(p.sessionId, "real-model-1");
      assert.equal(p.provider, provider.name);
      assert.ok(p.sourceRefs.length > 0);
      assert.ok(p.capturedAt > 0);
    }

    // 6. La congettura del transcript è conservata con stato esplorativo
    //    (mapping v4: ipotesi/congettura → hypothesis; mai scartata, mai promossa).
    assert.ok(
      result.memories.some((m) => m.epistemic === "hypothesis" || m.epistemic === "inferred"),
      "la congettura (bandwidth vs compute) dovrebbe essere conservata con stato esplorativo",
    );
  },
);