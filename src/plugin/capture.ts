/**
 * brain-archive — cattura selettiva dei contenuti dei tool (D16).
 *
 * Si aggancia all'hook reale `tool.execute.after` di OpenCode (ToolHooks,
 * `@opencode/plugin/dist/promise/tool.d.ts`): per ogni chiamata completata
 * decide SE e COSA catturare, con tre controlli espliciti:
 *
 * 1. allowlist di tool documentali (default: read, skill, webfetch, fetch) —
 *    bash, grep, glob e gli altri non producono "materie documentali" e non
 *    vengono catturati; `edit`/`write` non si catturano ma segnala che una
 *    fonte letta è stata APPLICATA (`markApplied`, status read → applied);
 * 2. limite di dimensione per estratto (`captureMaxChars`, default 4000):
 *    si tiene la testa del contenuto (header/contesto), mai l'output completo;
 * 3. filtraggio segreti: pattern noti (chiavi private, `api_key=…`, bearer
 *    token, key style `sk-…`) scartano l'estratto prima di qualsiasi scrittura.
 *
 * Il dedup globale per hash e la provenienza multipla (`acquired_source`)
 * vivono nel core (`captureContent`).
 * Di OpenCode qui si usa solo la forma dell'hook: tutta la decisione è testabile
 * con input fake.
 */
import type { BrainDb } from "../core/index.ts";
import {
  captureContent,
  markApplied,
  type AcquisitionSourceKind,
} from "../core/index.ts";

/** Tool documentali catturati di default (configurabile: `captureTools`). */
export const DEFAULT_CAPTURE_TOOLS: readonly string[] = ["read", "skill", "webfetch", "fetch"];

/** Tool che non si catturano ma marcano una fonte come applicata nella sessione. */
export const APPLY_TOOLS: readonly string[] = ["edit", "write"];

/** Default del limite per estratto (allineato ad ACQ_ITEM_MAX_CHARS del core). */
export const DEFAULT_CAPTURE_MAX_CHARS = 4_000;

/**
 * Pattern di segreti: un estratto che ne contiene uno viene scartato.
 * Falsi positivi acceptable (perdiamo un estratto), falsi negativi no.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|ghp|gho|xox[baprs]|AIza)[-_][A-Za-z0-9_-]{12,}\b/,
  /\b(api[_-]?key|apikey|secret|token|password|passwd|pwd|credential)\b\s*[:=]\s*["']?[^\s"']{6,}/i,
  /\b(bearer|authorization)\s+[A-Za-z0-9\-._~+/]{16,}={0,2}/i,
];

export interface CapturePlan {
  sourceKind: AcquisitionSourceKind;
  /** Path, id/nome skill o URL della fonte originale. */
  sourceRef: string;
  /** Posizione nella fonte (es. "L3-42" per offset/limit), se nota. */
  location?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function firstString(input: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Mappa la chiamata di un tool su una fonte documentale. `null` se il tool
 * non produce contenuti da acquisire (o l'input non ha un riferimento usabile).
 */
export function planCapture(toolName: string, input: unknown): CapturePlan | null {
  if (!isRecord(input)) return null;
  switch (toolName) {
    case "read": {
      const path = firstString(input, ["filePath", "path", "file"]);
      if (!path) return null;
      const offset = numberOrNull(input["offset"]);
      const limit = numberOrNull(input["limit"]);
      const location =
        offset != null && limit != null
          ? `L${offset}-${offset + limit}`
          : offset != null
            ? `L${offset}`
            : undefined;
      return { sourceKind: "file", sourceRef: path, ...(location ? { location } : {}) };
    }
    case "skill": {
      const name = firstString(input, ["name", "skill", "id"]);
      return name ? { sourceKind: "skill", sourceRef: name } : null;
    }
    case "webfetch":
    case "fetch": {
      const url = firstString(input, ["url", "uri", "href"]);
      return url ? { sourceKind: "url", sourceRef: url } : null;
    }
    default:
      return null;
  }
}

/** Path su cui un tool di edit/write ha operato (per `markApplied`). */
export function planApply(toolName: string, input: unknown): string | null {
  if (!APPLY_TOOLS.includes(toolName) || !isRecord(input)) return null;
  return firstString(input, ["filePath", "path", "file"]);
}

/**
 * Testo dell'estratto dal `Tool.Result` dell'hook: `content` (stringa o part
 * text) è la forma documentale; `output` (stringa o JSON) il fallback.
 * Tronca a `maxChars` tenendo la testa. `null` se non c'è testo utilizzabile.
 */
export function extractResultText(result: unknown, maxChars: number): string | null {
  if (!isRecord(result)) return null;
  const parts: string[] = [];
  const content = result["content"];
  if (typeof content === "string" && content.trim()) {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string" && part["text"].trim()) {
        parts.push(part["text"]);
      }
    }
  }
  if (parts.length === 0) {
    const output = result["output"];
    if (typeof output === "string" && output.trim()) parts.push(output);
    else if (output != null && typeof output === "object") {
      try {
        const json = JSON.stringify(output);
        if (json && json !== "{}") parts.push(json);
      } catch {
        // output non serializzabile: nessun testo.
      }
    }
  }
  if (parts.length === 0) return null;
  const text = parts.join("\n").trim();
  if (!text) return null;
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/** true se l'estratto contiene pattern noti di segreti/credenziali. */
export function containsSecrets(content: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(content));
}

export interface CaptureHookDeps {
  db: BrainDb;
  /** Allowlist dei tool da catturare (default `DEFAULT_CAPTURE_TOOLS`). */
  tools?: readonly string[];
  /** Limite di caratteri per estratto (default 4000). */
  maxChars?: number;
  /** Log iniettabile (default: nessun output). */
  log?: (message: string, detail?: unknown) => void;
}

export interface CaptureHook {
  /** Handler dell'hook `tool.execute.after`. Non rigetta mai: gli errori finiscono nel log. */
  onToolAfter(input: unknown): void;
}

/**
 * Cattura selettiva: allowlist → plan della fonte → estratto limitato →
 * filtraggio segreti → `captureContent` (dedup nel core). I tool di apply
 * marcano le fonti lette come `applied` nella stessa sessione.
 */
export function createCaptureHook(deps: CaptureHookDeps): CaptureHook {
  const tools = deps.tools ?? DEFAULT_CAPTURE_TOOLS;
  const maxChars = deps.maxChars ?? DEFAULT_CAPTURE_MAX_CHARS;

  return {
    onToolAfter(input: unknown): void {
      try {
        if (!isRecord(input)) return;
        if (input["status"] !== "completed") return; // errori e interruzioni: niente
        const toolName = typeof input["tool"] === "string" ? (input["tool"] as string) : "";
        const sessionId = typeof input["sessionID"] === "string" ? (input["sessionID"] as string) : "";
        if (!toolName || !sessionId) return;

        // edit/write: non si catturano, ma una fonte letta su quel path è ora
        // "applicata" nella sessione (distinzione read vs. applied).
        const applyPath = planApply(toolName, input["input"]);
        if (applyPath) {
          markApplied(deps.db, sessionId, applyPath);
          return;
        }

        if (!tools.includes(toolName)) return;
        const plan = planCapture(toolName, input["input"]);
        if (!plan) return;
        const text = extractResultText(input["result"], maxChars);
        if (!text) return;
        if (containsSecrets(text)) {
          deps.log?.(`brain-archive: estratto scartato (segreti) da ${toolName} ${plan.sourceRef}`);
          return;
        }
        captureContent(deps.db, {
          sessionId,
          messageId: typeof input["messageID"] === "string" ? (input["messageID"] as string) : null,
          toolCallId: typeof input["id"] === "string" ? (input["id"] as string) : null,
          toolName,
          sourceKind: plan.sourceKind,
          sourceRef: plan.sourceRef,
          ...(plan.location ? { location: plan.location } : {}),
          content: text,
        });
      } catch (err) {
        // La cattura non deve mai rompere l'esecuzione dei tool host.
        deps.log?.("brain-archive: cattura tool fallita", err);
      }
    },
  };
}