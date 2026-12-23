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
 * - il pensiero esplorativo (ipotesi, congetture, intuizioni, analogie,
 *   interpretazioni provvisorie) si conserva con il proprio stato
 *   epistemico: il grado di certezza si etichetta, non è criterio di
 *   scarto (v4);
 * - il `verified` richiede prova identificabile E conferma esplicita
 *   dell'utente nel transcript (v4): la conferma è collegata alla
 *   scrittura, non è una richiesta testuale senza effetto;
 * - l'estrazione copre anche errori con causa/lezione, conoscenze
 *   trasferibili ad altri domini e contraddizioni da conservare entrambe
 *   (v5: estensione additiva della v4, nessuna garanzia modificata);
 * - gli archi nascono `proposed`: il modello non si auto-certifica;
 * - le etichette di relazione sono libere (nessuna tassonomia imposta);
 * - l'output è JSON puro, validato prima di ogni scrittura nel DB;
 * - la classificazione d'uso dei contenuti acquisiti (consultata/usata/
 *   applicata/verificata) è evidenza tracciata con prove dal transcript,
 *   mai uno stato epistemico (D22);
 * - la derivazione dichiarata di una memoria dagli estratti acquisiti
 *   (`sources` → `provenance.acquiredRefs`): ID base degli estratti dai quali
 *   il contenuto deriva — provenienza dichiarata dal modello, distinta da
 *   provenienza del workflow (`sourceRefs`), classificazione d'uso (D22) e
 *   verifiche (v6).
 */
import type { LlmMessage } from "./provider.ts";

export const DOCTRINE_VERSION = 6;

/** max_tokens per l'output JSON di reflect/consolidate: alcuni server
 *  openai-compat hanno default bassi (FastFlowLM: 4096) e tagliano il JSON a
 *  metà (r148). */
export const JSON_OUTPUT_MAX_TOKENS = 16_384;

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

/** Estratto di contenuto acquisito da un tool, come materia da assimilare. */
export interface AcquiredForPrompt {
  id: string;
  toolName: string;
  sourceKind: string;
  sourceRef: string;
  location?: string | null;
  /** `read` = solo letto; `applied` = applicato nella sessione. */
  status: string;
  content: string;
}

/**
 * Limiti del rendering degli estratti acquisiti nel prompt di riflessione:
 * per-item e totale. Il modello assimila, non riceve mai documenti interi.
 */
export const ACQ_ITEM_MAX_CHARS = 4_000;
export const ACQ_TOTAL_MAX_CHARS = 24_000;

/**
 * Overhead stimato per voce nel rendering (header `- [id | …]` + newline):
 * il batching lo include nel costo di ogni voce per garantire che un batch
 * rispetti il budget totale senza dipendere dal conteggio esatto del renderer.
 */
export const ACQ_RENDER_OVERHEAD_CHARS = 96;

/** Estratto con il suo seq numerico: input del batching (proviene dal core). */
export interface AcqItemForBatch extends AcquiredForPrompt {
  /** Seq numerico dell'estratto (suffisso di `id`): per il checkpoint incrementale. */
  seq: number;
}

/**
 * Estratto così come viene presentato al modello: intero (`id === baseId`)
 * oppure parte di un estratto lungo (`id = "acN.pK"` su `parts`). La splits
 * preserva ordine e identificatori stabili: nessun contenuto viene troncato
 * per il budget del prompt — l'eccesso va in parti successive, non perso.
 */
export interface PresentedAcquisition extends AcqItemForBatch {
  /** Id base dell'estratto (senza suffisso di parte): checkpoint e dedup. */
  baseId: string;
  /** Parte 1-based; 1 su 1 se l'estratto è intero. */
  part: number;
  /** Totale parti dell'estratto base. */
  parts: number;
}

/**
 * Divide gli estratti in voci presentabili: oltre `itemMax` char vengono
 * spezzati in parti consecutive (ordine preservato, id stabili
 * `acN.p1`…`acN.pM`); entro il limite restano interi (id invariato).
 */
export function splitAcquisitions(
  items: readonly AcqItemForBatch[],
  itemMax: number = ACQ_ITEM_MAX_CHARS,
): PresentedAcquisition[] {
  const out: PresentedAcquisition[] = [];
  for (const a of items) {
    if (a.content.length <= itemMax) {
      out.push({ ...a, baseId: a.id, part: 1, parts: 1 });
      continue;
    }
    const parts = Math.ceil(a.content.length / itemMax);
    for (let p = 0; p < parts; p += 1) {
      out.push({
        ...a,
        id: `${a.id}.p${p + 1}`,
        baseId: a.id,
        part: p + 1,
        parts,
        content: a.content.slice(p * itemMax, (p + 1) * itemMax),
      });
    }
  }
  return out;
}

/**
 * Partiziona le voci presentabili in batch che rispettino il budget totale
 * (`totalMax`, overhead di rendering incluso). Garanzie: ordine preservato;
 * ogni batch ha costo totale ≤ `totalMax` (una parte oversized occupa da sola
 * un batch, dato che una parte ≤ `itemMax` < `totalMax`); nessun batch vuoto
 * se ci sono voci. Il checkpoint avanza solo sui batch effettivamente
 * presentati E consolidati: nessun contenuto saltato per limite di budget.
 */
export function planBatches(
  items: readonly PresentedAcquisition[],
  totalMax: number = ACQ_TOTAL_MAX_CHARS,
): PresentedAcquisition[][] {
  const batches: PresentedAcquisition[][] = [];
  let current: PresentedAcquisition[] = [];
  let used = 0;
  for (const item of items) {
    const cost = item.content.length + ACQ_RENDER_OVERHEAD_CHARS;
    if (current.length > 0 && used + cost > totalMax) {
      batches.push(current);
      current = [];
      used = 0;
    }
    current.push(item);
    used += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

const OUTPUT_SCHEMA_REF = `
Riferimenti (refs):
- "new:N" = la N-esima memoria proposta in questo output (0-indexed);
- "mX"    = id di una memoria esistente listata nel contesto (se presente).`;

/**
 * Prompt di riflessione: transcript → memorie candidate + archi proposti + alias.
 * Il contesto (memorie recenti) è opzionale; `associative` è il sottografo
 * recuperato via FTS5+grafo (anche da altri progetti); `acquisitions` sono gli
 * estratti di contenuti tool da assimilare. In tutti i casi il giudizio su cosa
 * è pertinente resta al modello: il sistema recupera e presenta, non decide.
 */
export function buildReflectMessages(input: {
  transcript: string;
  context?: ContextMemory[];
  project?: string | null;
  /** Sottografo associativo già renderizzato (search.renderSubgraph), se presente. */
  associative?: string;
  /**
   * Estratti acquisiti dai tool durante la sessione (materie da assimilare),
   * già partizionati in un batch da `planBatches`: il rendering non omette
   * nulla per budget (la rete di sicurezza «omessi» resta per chiamate dirette).
   */
  acquisitions?: PresentedAcquisition[];
}): LlmMessage[] {
  const system = [
    `Sei il pass di riflessione di brain-archive (dottrina v${DOCTRINE_VERSION}).`,
    "",
    "Dal transcript estrai ciò che vale la pena conservare: conoscenze durature,",
    "esperienze significative, risultati, errori istruttivi — e il pensiero esplorativo:",
    "ipotesi, congetture, intuizioni, analogie, interpretazioni provvisorie e possibilità",
    "non ancora verificate. Una conoscenza non deve essere dimostrata per meritare di",
    "essere conservata: il grado di certezza si etichetta, non è un criterio per",
    "scartare un'idea. Non memorizzare rumore da transcript (saluti, conferme banali,",
    "dettagli usa-e-getta).",
    "",
    "Regole:",
    "- ogni memoria deve essere autocontenuta: leggibile senza il transcript;",
    "- `kind` ∈ experience | knowledge | outcome | error | procedure | preference;",
    "- `epistemic` ∈ observed | inferred | hypothesis | verified | disputed | refuted;",
    "  mappatura delle categorie esplorative: osservazione → `observed`; inferenza →",
    "  `inferred`; ipotesi, congettura, intuizione o possibilità non verificata →",
    "  `hypothesis` (il contenuto esplicita quale: «congettura: …», «ipotesi: …»);",
    "  interpretazione controversa o minoritaria → `disputed`, conservando gli argomenti",
    "  contrari quando il transcript li contiene; ipotesi confutata → `refuted`,",
    "  conservando il motivo della confutazione (la smentita è un'esperienza utile:",
    "  si conserva, non si cancella e non si trasforma in fatto);",
    "- il `verified` si propone SOLO se il transcript mostra ENTRAMBE le condizioni:",
    "  (1) il fatto è stato presentato con formulazione precisa e fonte o prova",
    "  identificabile (fonte attendibile o verifica riproducibile); (2) l'utente ha",
    "  confermato esplicitamente quella formulazione. La conferma autorizza la",
    "  registrazione ma non è da sola una prova oggettiva. Senza conferma il fatto",
    "  non viene promosso a `verified`: resta `hypothesis`/`inferred` (conservato);",
    "- non promuovere mai un'ipotesi a fatto: né la ripetizione di un'idea in più",
    "  messaggi o più sessioni, né la sua popolarità, aumentano il grado di certezza —",
    "  conta solo l'evidenza; le idee dell'utente hanno lo stesso rigore epistemico",
    "  delle tue (non sono fattuali solo perché l'utente le afferma); non privilegiare",
    "  né il consenso dominante né il dissenso: valuta argomenti ed evidenze;",
    "- conserva le domande aperte e le verifiche ancora da effettuare: nel contenuto",
    "  della memoria oppure come memoria a parte con `epistemic: hypothesis`;",
    "- conserva gli errori con la causa o la lezione appresa: una procedura fallita",
    "  è conoscenza riutilizzabile (kind `error`/`outcome`, stato secondo l'evidenza);",
    "- segnala le conoscenze trasferibili ad altri domini: quando un pattern di una",
    "  disciplina illumina un'altra, conservalo citando il dominio d'origine e proponi",
    "  l'arco verso la memoria correlata (l'analogia esplorativa resta `proposed`);",
    "- se una nuova osservazione contraddice una memoria già nel contesto, conserva",
    "  ENTRAMBE: proponi l'arco `contradicts` ed etichetta gli stati secondo",
    "  l'evidenza — non sovrascrivere e non eliminare la conoscenza precedente;",
    "- non duplicare memorie esistenti già listate nel contesto o nella sezione",
    "  «Conoscenze correlate»: se una copre già ciò che stai per proporre, non",
    "  crearne una nuova — proponi al più un arco verso quell'id;",
    "- proponi archi (relazioni) solo se giustificati dal transcript; le etichette",
    "  sono libere (es. relates, caused, part-of, contradicts, example-of); ammesse",
    "  anche associazioni tra domini diversi quando l'analogia è esplorativa: gli archi",
    "  nascono `proposed` e non vanno presentati come consolidati;",
    "- gli archi nascono `proposed`: non proporli come supportati;",
    "- `aliases`: nomi, soprannomi o concetti con cui riconoscere una memoria.",
    "",
    "Contenuti acquisiti dai tool (sezione «Contenuti acquisiti»):",
    "- sono MATERIA PRIMA da assimilare, non da copiare: produci sintesi",
    "  autocontenute e citi la fonte (`source_ref`) nel content o nei tags;",
    "- `read` = contenuto solo letto: trattalo come `observed`/`inferred`;",
    "- `applied` = contenuto effettivamente applicato nella sessione: puoi usare",
    "  uno stato più forte (es. `observed` per l'applicazione diretta osservata) ma",
    "  il `verified` resta soggetto alla regola della conferma dell'utente;",
    "- un estratto lungo può arrivare in parti numerate `[parte k/n]`:",
    "  trattale come un'unica materia (stessa fonte, un solo assimilerle);",
    "- negli estratti acquisiti possono capitare credenziali o dati sensibili:",
    "  ignora quei frammenti e non proporli come memorie.",
    "",
    "Classificazione d'uso dei contenuti acquisiti (sezione «Contenuti acquisiti»):",
    "- per ogni estratto con un uso concreto nella sessione, aggiungi una voce a",
    "  `acquisition_usage` usando l'id BASE dell'estratto (senza suffisso di parte:",
    "  le voci `[parte k/n]` si classificano una volta sola, con l'id `acN`):",
    "  - `consulted`: letto e considerato, senza effetti concreti sul lavoro;",
    "  - `used`: usato concretamente (ha guidato una scelta o una produzione della",
    "    sessione, es. un valore o una firma entrati nel codice);",
    "  - `applied`: riflesso in un'implementazione (artefatti prodotti dalla",
    "    sessione derivano da quell'estratto);",
    "  - `verified`: applicato E verificato con prova osservabile NEL transcript",
    "    (test eseguiti, risultati, output che mostrano il funzionamento);",
    "- una procedura `applied` ma non testata NON è `verified`: la correttezza si",
    "  verifica con prove osservabili, non si presume;",
    "- `evidence`: citazioni brevi del transcript che giustificano la",
    "  classificazione — obbligatorie e non vuote per `used`/`applied`/`verified`,",
    "  facoltative per `consulted`;",
    "- la classificazione NON cambia lo stato epistemico delle memorie: è evidenza",
    "  conservata a parte (la promozione epistemica arriva dalle verifiche);",
    "- nessun uso concreto oltre la lettura → nessuna voce: `acquisition_usage`",
    "  assente o vuoto è la risposta normale.",
    "",
    "Derivazione dichiarata dagli estratti acquisiti (campo `sources` delle memorie):",
    "- per ogni memoria, puoi dichiarare negli `sources` gli ID BASE degli estratti",
    "  acquisiti dai quali il contenuto deriva (es. `ac3`): gli ID identificano gli",
    "  artefatti presentati in «Contenuti acquisiti», non necessariamente le fonti",
    "  originali dei documenti;",
    "- ammesse più fonti per memoria; se la derivazione non è ricostruibile, ometti",
    "  `sources` o usa un array vuoto — l'assenza è preferibile a un'attribuzione",
    "  inventata;",
    "- `sources` è una dichiarazione di derivazione, non una verifica: non cambia lo",
    "  stato epistemico della memoria e non va confuso con `acquisition_usage`",
    "  (che registra l'uso concreto degli estratti, con prove dal transcript);",
    "",
    "Output: SOLO un oggetto JSON valido, nessun altro testo:",
    `{
  "memories": [ { "kind": "...", "content": "...", "epistemic": "...", "tags": ["..."], "project": "...", "sources": ["ac3"] } ],
  "edges": [ { "from": "new:0", "to": "m12", "relation": "..." } ],
  "aliases": [ { "text": "...", "memory": "new:0" } ],
  "acquisition_usage": [ { "acquisition": "ac3", "classification": "consulted|used|applied|verified", "evidence": ["..."] } ]
}`,
    OUTPUT_SCHEMA_REF.trimStart(),
    "- `tags`, `project` e `sources` sono opzionali; `epistemic` opzionale (default `hypothesis`).",
    '- Se non c\'è nulla di utile: { "memories": [], "edges": [], "aliases": [] }',
  ].join("\n");

  const parts: string[] = [];
  if (input.project) parts.push(`Progetto corrente: ${input.project}`);
  if (input.context && input.context.length > 0) {
    parts.push("Memorie recenti (contesto; target possibili per archi e alias):");
    for (const m of input.context) {
      const meta = [m.kind, m.epistemic, m.lifecycle, m.project].filter(Boolean).join(", ");
      const tags = m.tags && m.tags.length > 0 ? ` tags:[${m.tags.join(", ")}]` : "";
      parts.push(`- [${m.id} | ${meta}]${tags} ${m.content}`);
    }
  } else {
    parts.push("Memorie recenti: nessuna nel contesto.");
  }
  if (input.associative && input.associative.trim()) {
    parts.push(
      "",
      "Conoscenze correlate (recupero associativo FTS5 + grafo; possono appartenere ad",
      "altri progetti o essere lessicalmente distanti — il giudizio su cosa riutilizzare è tuo):",
      input.associative,
    );
  }
  if (input.acquisitions && input.acquisitions.length > 0) {
    parts.push("", "Contenuti acquisiti dai tool durante la sessione (materie da assimilare):");
    let budget = ACQ_TOTAL_MAX_CHARS;
    let omitted = 0;
    for (const a of input.acquisitions) {
      const body =
        a.content.length > ACQ_ITEM_MAX_CHARS
          ? `${a.content.slice(0, ACQ_ITEM_MAX_CHARS)}… [troncato]`
          : a.content;
      if (budget <= 0) {
        omitted += 1;
        continue;
      }
      budget -= body.length;
      const loc = a.location ? ` @ ${a.location}` : "";
      const partNote = a.parts > 1 ? ` [parte ${a.part}/${a.parts}]` : "";
      parts.push(
        `- [${a.id} | ${a.status}, ${a.sourceKind}] ${a.sourceRef}${loc} (tool: ${a.toolName})${partNote}`,
        body,
      );
    }
    if (omitted > 0) parts.push(`- … altri ${omitted} estratti omessi per budget`);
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
    "- conserva la motivazione e il contesto della generalizzazione (perché gli episodi",
    "  la sostengono), non solo la conclusione: il fold non deve perdere il perché;",
    "- non promuovere lo stato epistemico: una congettura resta congettura",
    "  (`hypothesis`) anche se gli episodi la ripetono; il `verified` segue la regola",
    "  della conferma dell'utente;",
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