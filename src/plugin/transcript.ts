/**
 * brain-archive — transcript di sessione per la riflessione.
 *
 * Due forme di messaggio circolano in OpenCode:
 * - i messaggi **persistiti** (`ctx.session.context` → `SessionMessageInfo[]`,
 *   discriminante `type`) — sono la fonte del transcript per la riflessione;
 * - i messaggi AI SDK dell'hook `context` (discriminante `role`, content con
 *   part `text`/`media`) — da cui serve solo il primo messaggio utente, per
 *   il retrieval del sottografo.
 *
 * Entrambe le forme arrivano dal runtime host: qui si valida a mano (mai
 * trust del type system) e si appiattisce in testo leggibile dal modello.
 */

/** Limite di sicurezza del transcript: si tiene la coda (il recente conta). */
export const MAX_TRANSCRIPT_CHARS = 100_000;

/** Limite della query di retrieval costruita dai messaggi utente. */
export const DEFAULT_QUERY_MAX_CHARS = 2_000;

export interface FlattenResult {
  transcript: string;
  /** Messaggi "significativi" (user + assistant con contenuto): per il delta idle→idle. */
  messageCount: number;
  truncated: boolean;
  /**
   * Indice del primo messaggio significativo INTERAMENTE presente nel
   * transcript prodotto: senza troncatura coincide con `fromSignificant`; con
   * troncatura (coda mantenuta) identifica la prima sezione realmente
   * presentata — il checkpoint non deve mai oltrepassarla (D24).
   */
  presentedFrom: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Appiattisce i messaggi persistiti di sessione in transcript.
 * - `user` → `user: <text>`
 * - `assistant` → una riga `assistant:` per ogni text part, una riga
 *   `assistant tool:` per ogni call (nome + stato, senza input/output: il
 *   valore per la riflessione è la traiettoria, non il payload dei tool —
 *   i contenuti documentali arrivano via acquisizione selettiva, D16).
 * - `reasoning`, system, synthetic, compaction, idle, ecc. → saltati.
 */
export function flattenTranscript(
  messages: readonly unknown[],
  maxChars: number = MAX_TRANSCRIPT_CHARS,
): FlattenResult {
  return flattenWindow(messages, 0, maxChars);
}

/**
 * Come `flattenTranscript` ma salta i primi `fromSignificant` messaggi
 * significativi: la riflessione incrementale manda nel prompt solo il
 * contenuto nuovo, mantenendo una coda di contesto recente per interpretarlo.
 * `messageCount` conta SEMPRE tutti i messaggi significativi (il delta
 * idle→idle del trigger lavora sul totale, non sulla finestra).
 */
export function flattenWindow(
  messages: readonly unknown[],
  fromSignificant: number,
  maxChars: number = MAX_TRANSCRIPT_CHARS,
): FlattenResult {
  const lines: string[] = [];
  // Offset di partenza (nella stringa unita) della prima riga di ogni messaggio
  // della finestra: serve a individuare il primo messaggio INTEGRAMENTE
  // trattenuto dopo la troncatura (D24).
  const msgOffsets: number[] = [];
  let cursor = 0;
  let seen = 0; // messaggi significativi incontrati (finestra esclusa)
  let messageCount = 0;
  const addWindowMessage = (msgLines: readonly string[]) => {
    if (msgLines.length === 0) return;
    msgOffsets.push(cursor);
    for (const line of msgLines) {
      lines.push(line);
      cursor += line.length + 1; // +1 per lo "\n" di giunzione
    }
  };
  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    const type = msg["type"];
    if (type === "user") {
      const text = str(msg["text"]);
      if (!text) continue;
      messageCount += 1;
      if (seen >= fromSignificant) addWindowMessage([`user: ${text}`]);
      seen += 1;
      continue;
    }
    if (type === "assistant") {
      const content = msg["content"];
      if (!Array.isArray(content)) continue;
      const msgLines: string[] = [];
      for (const part of content) {
        if (!isRecord(part)) continue;
        const partType = part["type"];
        if (partType === "text") {
          const text = str(part["text"]);
          if (text) msgLines.push(`assistant: ${text}`);
        } else if (partType === "tool") {
          const name = str(part["name"]) ?? "?";
          const state = isRecord(part["state"]) ? part["state"] : undefined;
          const status = state ? str(state["status"]) ?? "unknown" : "unknown";
          msgLines.push(`assistant tool: ${name} [${status}]`);
        }
        // reasoning e altre part: interne, non servono alla riflessione.
      }
      if (msgLines.length === 0) continue;
      messageCount += 1;
      if (seen >= fromSignificant) addWindowMessage(msgLines);
      seen += 1;
      continue;
    }
    // system/synthetic/compaction/idle/…: non partecipano al transcript.
  }
  let transcript = lines.join("\n");
  let truncated = false;
  let presentedFrom = Math.min(fromSignificant, messageCount);
  if (transcript.length > maxChars) {
    const cut = transcript.length - maxChars;
    // Primo messaggio della finestra la cui prima riga inizia DOPO il taglio:
    // tutte le sue righe sono integralmente trattenute. I messaggi precedenti
    // sono parziali o caduti: non contano come presentati (D24).
    let idx = msgOffsets.findIndex((off) => off >= cut);
    if (idx < 0) idx = msgOffsets.length;
    presentedFrom = Math.min(fromSignificant + idx, messageCount);
    transcript = transcript.slice(-maxChars);
    truncated = true;
  }
  return { transcript, messageCount, truncated, presentedFrom };
}

/**
 * Query per il retrieval associativo pre-riflessione: i testi dei messaggi
 * utente della sessione (forma persistita `{type:"user", text}`), concatenati
 * e limitati a `maxChars`. I messaggi utente portano intenti e concetti; il
 * testo assistant è esito (sarà riflessato), non query. `null` se la sessione
 * non ha ancora messaggi utente.
 *
 * Legacy: usa l'INTERA sessione. Il pass di riflessione usa
 * `buildReflectQueryForWindow` (finestra recente + fonti degli estratti
 * pending): il transcript iniziale non deve dominare il retrieval di sessioni
 * lunghe che cambiano argomento.
 */
export function buildReflectQuery(
  messages: readonly unknown[],
  maxChars: number = DEFAULT_QUERY_MAX_CHARS,
): string | null {
  const parts: string[] = [];
  let total = 0;
  for (const msg of messages) {
    if (!isRecord(msg) || msg["type"] !== "user") continue;
    const text = str(msg["text"]);
    if (!text) continue;
    parts.push(text);
    total += text.length;
    if (total >= maxChars) break;
  }
  if (parts.length === 0) return null;
  const joined = parts.join("\n");
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}

export interface ReflectQueryWindowInput {
  messages: readonly unknown[];
  /** Indice del primo messaggio significativo della finestra (semantica `flattenWindow`). */
  fromSignificant: number;
  /** Riferimenti delle fonti degli estratti pending (file/skill/URL): contenuti documentali dello stesso intervallo. */
  acquisitionRefs?: readonly (string | null | undefined)[] | null;
  maxChars?: number;
}

/**
 * Query di retrieval per la riflessione incrementale (fix criticità 2).
 *
 * Priorità: (a) testi utente della NUOVA finestra da consolidare — ciò su cui
 * il pass sta riflettendo davvero; (b) riferimenti alle fonti dei contenuti
 * acquisiti nello stesso intervallo (estratti pending); (c) contesto precedente
 * limitato SOLO come fallback: se la finestra non ha testo utente e non ci sono
 * fonti, gli ultimi messaggi utente che stanno nel budget.
 *
 * Con testo di finestra il contesto precedente NON viene aggiunto: il modello
 * lo vede comunque nel transcript (coda di contesto); la query serve al
 * retrieval, non alla narrazione. L'inizio della sessione non deve dominare
 * sessioni lunghe cambiate di argomento più volte.
 */
export function buildReflectQueryForWindow(input: ReflectQueryWindowInput): string | null {
  const maxChars = input.maxChars ?? DEFAULT_QUERY_MAX_CHARS;
  const windowTexts: string[] = [];
  const tailTexts: string[] = [];
  let seen = 0;
  for (const msg of input.messages) {
    if (!isRecord(msg)) continue;
    const type = msg["type"];
    if (type === "user") {
      const text = str(msg["text"]);
      if (!text) continue;
      (seen >= input.fromSignificant ? windowTexts : tailTexts).push(text);
      seen += 1;
      continue;
    }
    if (type === "assistant") {
      // Regola di significatività identica a `flattenWindow`: assistant con
      // parte text non vuota o parte tool.
      const content = msg["content"];
      if (!Array.isArray(content)) continue;
      let significant = false;
      for (const part of content) {
        if (!isRecord(part)) continue;
        const partType = part["type"];
        if (partType === "tool" || (partType === "text" && str(part["text"]) != null)) {
          significant = true;
          break;
        }
      }
      if (significant) seen += 1;
    }
  }

  const refs = [
    ...new Set(
      (input.acquisitionRefs ?? [])
        .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        .map((r) => r.trim()),
    ),
  ];
  const refsLine = refs.length > 0 ? `Fonti consultate: ${refs.join(", ")}` : "";
  const windowJoined = windowTexts.join("\n");

  if (windowJoined || refsLine) {
    // Le fonti sono corte ad alto segnale: budget riservato per prime. La
    // finestra prende il resto; se supera il budget tiene la porzione più
    // recente (il recente conta).
    let budget = maxChars;
    let refsPart = "";
    if (refsLine) {
      refsPart = refsLine.length > budget ? refsLine.slice(0, budget) : refsLine;
      budget -= refsPart.length + 1;
    }
    let windowPart = "";
    if (windowJoined && budget > 0) {
      windowPart = windowJoined.length > budget ? windowJoined.slice(-budget) : windowJoined;
    }
    const sections = [windowPart, refsPart].filter((part) => part.length > 0);
    return sections.length > 0 ? sections.join("\n") : null;
  }

  // Fallback: contesto precedente limitato (messaggi utente recenti che stanno
  // nel budget, dal più recente).
  let tail = "";
  for (const text of [...tailTexts].reverse()) {
    const candidate = tail ? `${text}\n${tail}` : text;
    if (candidate.length > maxChars) break;
    tail = candidate;
  }
  return tail || null;
}

/**
 * Primo messaggio utente dai messaggi AI SDK dell'hook `context`
 * (`{role, content: [{type:"text", text} | …]}`): i text part del primo
 * messaggio user, concatenati. `null` se non c'è ancora un messaggio utente.
 */
export function extractFirstUserText(messages: readonly unknown[]): string | null {
  for (const msg of messages) {
    if (!isRecord(msg) || msg["role"] !== "user") continue;
    const content = msg["content"];
    if (!Array.isArray(content)) continue;
    const texts: string[] = [];
    for (const part of content) {
      if (!isRecord(part) || part["type"] !== "text") continue;
      const text = str(part["text"]);
      if (text) texts.push(text);
    }
    if (texts.length > 0) return texts.join("\n");
    // messaggio user senza testo (solo media): continua a cercare.
  }
  return null;
}