/**
 * brain-archive — dottrina di riflessione/consolidamento (versionata nel repo).
 *
 * I prompt non sono testo libero sparpagliato nel codice: questa versione
 * (`DOCTRINE_VERSION`) è il contratto con il modello ed è testata. La
 * documentazione umana della dottrina è in docs/doctrine.md.
 *
 * Discipline codificate qui (dal piano e dai contratti kernel):
 * - il modello giudica cosa è utile; il sistema orchestra e valida;
 * - ogni memoria proposta è autocontenuta (leggibile senza il transcript);
 * - gli archi nascono `proposed`: il modello non si auto-certifica;
 * - le etichette di relazione sono libere (nessuna tassonomia imposta);
 * - l'output è JSON puro, validato prima di ogni scrittura nel DB.
 */
import type { LlmMessage } from "./provider.ts";

export const DOCTRINE_VERSION = 1;

/** Memoria esistente passata al modello come contesto/potenzi target di link. */
export interface ContextMemory {
  id: string;
  kind: string;
  epistemic: string;
  lifecycle?: string;
  content: string;
  tags?: string[];
  project?: string | null;
}

const OUTPUT_SCHEMA_REF = `
Riferimenti (refs):
- "new:N" = la N-esima memoria proposta in questo output (0-indexed);
- "mX"    = id di una memoria esistente listata nel contesto (se presente).`;

/**
 * Prompt di riflessione: transcript → memorie candidate + archi proposti + alias.
 * Il contesto (memorie esistenti) è opzionale: serve come target per i link e
 * per evitare duplicati.
 */
export function buildReflectMessages(input: {
  transcript: string;
  context?: ContextMemory[];
  project?: string | null;
}): LlmMessage[] {
  const system = [
    `Sei il pass di riflessione di brain-archive (dottrina v${DOCTRINE_VERSION}).`,
    "",
    "Dal transcript estrai SOLO ciò che vale la pena conservare a lungo termine:",
    "conoscenze durature, esperienze significative, risultati, errori istruttivi.",
    "Non memorizzare rumore da transcript (saluti, conferme banali, dettagli usa-e-getta).",
    "",
    "Regole:",
    "- ogni memoria deve essere autocontenuta: leggibile senza il transcript;",
    "- `kind` ∈ experience | knowledge | outcome | error | procedure | preference;",
    "- `epistemic` ∈ observed | inferred | hypothesis | verified | disputed | refuted;",
    "  per proposte dedotte usa `hypothesis`, per fatti diretti `observed`;",
    "- non duplicare memorie esistenti già listate nel contesto;",
    "- proponi archi (relazioni) solo se giustificati dal transcript; le etichette",
    "  sono libere (es. relates, caused, part-of, contradicts, example-of);",
    "- gli archi nascono `proposed`: non proporli come supportati;",
    "- `aliases`: nomi, soprannomi o concetti con cui riconoscere una memoria.",
    "",
    "Output: SOLO un oggetto JSON valido, nessun altro testo:",
    `{
  "memories": [ { "kind": "...", "content": "...", "epistemic": "...", "tags": ["..."], "project": "..." } ],
  "edges": [ { "from": "new:0", "to": "m12", "relation": "..." } ],
  "aliases": [ { "text": "...", "memory": "new:0" } ]
}`,
    OUTPUT_SCHEMA_REF.trimStart(),
    "- `tags` e `project` sono opzionali; `epistemic` opzionale (default `hypothesis`).",
    '- Se non c\'è nulla di utile: { "memories": [], "edges": [], "aliases": [] }',
  ].join("\n");

  const parts: string[] = [];
  if (input.project) parts.push(`Progetto corrente: ${input.project}`);
  if (input.context && input.context.length > 0) {
    parts.push("Memorie esistenti (contesto; target possibili per archi e alias):");
    for (const m of input.context) {
      const meta = [m.kind, m.epistemic, m.lifecycle, m.project].filter(Boolean).join(", ");
      const tags = m.tags && m.tags.length > 0 ? ` tags:[${m.tags.join(", ")}]` : "";
      parts.push(`- [${m.id} | ${meta}]${tags} ${m.content}`);
    }
  } else {
    parts.push("Memorie esistenti: nessuna nel contesto.");
  }
  parts.push("", "Transcript da riflettere:", input.transcript);
  return [
    { role: "system", content: system },
    { role: "user", content: parts.join("\n") },
  ];
}

/**
 * Prompt di consolidamento: episodi incrementali di una fonte → generalizzazioni
 * (knowledge), con fold-una-volta (`supersedes`) sulle conoscenze sostituite.
 */
export function buildConsolidateMessages(input: {
  sessionId: string;
  episodes: Array<{ seq: number; content: string }>;
  existingKnowledge: ContextMemory[];
  project?: string | null;
}): LlmMessage[] {
  const system = [
    `Sei il pass di consolidamento di brain-archive (dottrina v${DOCTRINE_VERSION}).`,
    "",
    "Ricevi gli episodi (esperienze grezze, numerati) di UNA sola fonte e le conoscenze",
    "già consolidate per quella fonte. Produci generalizzazioni (`knowledge`):",
    "",
    "- ogni conoscenza deve essere autocontenuta e derivare dagli episodi indicati in",
    "  `evidence` (i loro `seq`);",
    "- se una conoscenza esistente viene rifinata o sostituita, mettila in `supersedes`",
    "  (ref della memoria): il fold è una-a-una e reversibile — la vecchia memoria non",
    "  viene cancellata, resta leggibile per lineage;",
    "- non duplicare conoscenze esistenti: se un episodio non produce nuova conoscenza,",
    "  non proporre nulla per esso;",
    "- `epistemic` opzionale: per generalizzazioni dedotte usa `inferred`.",
    "",
    "Output: SOLO un oggetto JSON valido, nessun altro testo:",
    `{
  "knowledge": [ { "content": "...", "epistemic": "...", "supersedes": "m12" | "new:0" | null, "evidence": [3, 4] } ]
}`,
    OUTPUT_SCHEMA_REF.trimStart(),
    "- Se non c'è nulla da generalizzare: { \"knowledge\": [] }",
  ].join("\n");

  const lines: string[] = [];
  lines.push(`Fonte (sessionId): ${input.sessionId}`);
  if (input.project) lines.push(`Progetto corrente: ${input.project}`);
  lines.push("", `Episodi nuovi da consolidare (${input.episodes.length}):`);
  for (const e of input.episodes) {
    lines.push(`- [seq ${e.seq}] ${e.content}`);
  }
  lines.push("", "Conoscenze già consolidate per questa fonte:");
  if (input.existingKnowledge.length === 0) {
    lines.push("(nessuna)");
  } else {
    for (const m of input.existingKnowledge) {
      lines.push(`- [${m.id} | ${m.kind}, ${m.epistemic}] ${m.content}`);
    }
  }
  return [
    { role: "system", content: system },
    { role: "user", content: lines.join("\n") },
  ];
}

/**
 * Estrae l'oggetto JSON dall'output del modello: la dottrina richiede JSON
 * puro, ma il parsing tollera recinzioni ```json e prosa residua (rete di
 * sicurezza deterministica). Se non c'è alcun JSON parseabile → errore con
 * snippet: l'output non validato non entra mai nel DB.
 */
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    // fallback: sottostringa dal primo { all'ultimo }
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        /* caduta al throw sotto */
      }
    }
    throw new Error(
      `output modello: JSON non valido: ${candidate.length <= 200 ? candidate : `${candidate.slice(0, 200)}…`}`,
    );
  }
}