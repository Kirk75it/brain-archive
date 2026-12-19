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
  let seen = 0; // messaggi significativi incontrati (finestra esclusa)
  let messageCount = 0;
  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    const type = msg["type"];
    if (type === "user") {
      const text = str(msg["text"]);
      if (!text) continue;
      messageCount += 1;
      if (seen >= fromSignificant) lines.push(`user: ${text}`);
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
      if (seen >= fromSignificant) lines.push(...msgLines);
      seen += 1;
      continue;
    }
    // system/synthetic/compaction/idle/…: non partecipano al transcript.
  }
  let transcript = lines.join("\n");
  let truncated = false;
  if (transcript.length > maxChars) {
    transcript = transcript.slice(-maxChars);
    truncated = true;
  }
  return { transcript, messageCount, truncated };
}

/**
 * Query per il retrieval associativo pre-riflessione: i testi dei messaggi
 * utente della sessione (forma persistita `{type:"user", text}`), concatenati
 * e limitati a `maxChars`. I messaggi utente portano intenti e concetti; il
 * testo assistant è esito (sarà riflessato), non query. `null` se la sessione
 * non ha ancora messaggi utente.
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