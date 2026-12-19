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
 *   valore per la riflessione è la traiettoria, non il payload dei tool).
 * - `reasoning`, system, synthetic, compaction, idle, ecc. → saltati.
 */
export function flattenTranscript(
  messages: readonly unknown[],
  maxChars: number = MAX_TRANSCRIPT_CHARS,
): FlattenResult {
  const lines: string[] = [];
  let messageCount = 0;
  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    const type = msg["type"];
    if (type === "user") {
      const text = str(msg["text"]);
      if (text) {
        lines.push(`user: ${text}`);
        messageCount += 1;
      }
      continue;
    }
    if (type === "assistant") {
      const content = msg["content"];
      if (!Array.isArray(content)) continue;
      const before = lines.length;
      for (const part of content) {
        if (!isRecord(part)) continue;
        const partType = part["type"];
        if (partType === "text") {
          const text = str(part["text"]);
          if (text) lines.push(`assistant: ${text}`);
        } else if (partType === "tool") {
          const name = str(part["name"]) ?? "?";
          const state = isRecord(part["state"]) ? part["state"] : undefined;
          const status = state ? str(state["status"]) ?? "unknown" : "unknown";
          lines.push(`assistant tool: ${name} [${status}]`);
        }
        // reasoning e altre part: interne, non servono alla riflessione.
      }
      if (lines.length > before) messageCount += 1;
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