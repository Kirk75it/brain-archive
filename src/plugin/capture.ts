/**
 * brain-archive — cattura selettiva dei contenuti dei tool (D16).
 *
 * Si aggancia all'hook reale `tool.execute.after` di OpenCode (ToolHooks,
 * `@opencode/plugin/dist/promise/tool.d.ts`): per ogni chiamata completata
 * decide SE e COSA catturare, con controlli espliciti:
 *
 * 1. categorie di cattura (D21): `file-read` e `documentation` attive di
 *    default (read, skill, webfetch, fetch), `document-search` e
 *    `command-exec` disattivate (grep/glob, bash: NON si acquisisce
 *    automaticamente tutto ciò che restituisce un tool), `file-modify`
 *    (edit/write: non cattura contenuti ma segna che una fonte letta è stata
 *    APPLICATA, `markApplied`). Ogni categoria dichiara il proprio
 *    `enabled`/`maxChars`/`tools`; `captureTools`, se impostato esplicitamente,
 *    restringe ulteriormente la cattura dei contenuti (i marker di apply sono
 *    governati dalla categoria `file-modify`, non dall'allowlist);
 * 2. limite di dimensione per categoria (`maxChars` per categoria, o
 *    `captureMaxChars` globale come default: si tiene la testa del contenuto,
 *    mai l'output completo);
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
 * Categorie di operazione da cui può provenire materiale acquisibile (D21).
 * La configurazione dichiara QUALI categorie (e quali tool dentro ciascuna)
 * sono acquisibili, con gestione esplicita dei contenuti: non si acquisisce
 * automaticamente tutto ciò che restituisce un tool.
 */
export type CaptureCategory =
  | "file-read"
  | "document-search"
  | "documentation"
  | "command-exec"
  | "file-modify";

/** Configurazione per categoria (override parziali sul default). */
export interface CategoryConfig {
  enabled?: boolean;
  maxChars?: number;
  tools?: string[];
}

interface CategoryDefault {
  enabled: boolean;
  /** Limite proprio della categoria; assente → `captureMaxChars` globale. */
  maxChars?: number;
  tools: readonly string[];
}

/**
 * Default delle categorie: comportamento storico invariato (read, skill,
 * webfetch, fetch catturati; grep/glob/bash NO; edit/write = marker di apply).
 * `document-search` e `command-exec` sono opt-in espliciti: i risultati di
 * ricerca/comandi sono rumorosi e raramente materia documentale.
 */
export const DEFAULT_CAPTURE_CATEGORIES: Record<CaptureCategory, CategoryDefault> = {
  "file-read": { enabled: true, tools: ["read"] },
  "document-search": { enabled: false, maxChars: 2_000, tools: ["grep", "glob"] },
  documentation: { enabled: true, tools: ["webfetch", "fetch", "skill"] },
  "command-exec": { enabled: false, maxChars: 2_000, tools: ["bash"] },
  "file-modify": { enabled: true, tools: ["edit", "write"] },
};

/** Configurazione categoria dopo il merge di default/override/globali. */
export interface ResolvedCategoryConfig {
  enabled: boolean;
  maxChars: number;
  tools: string[];
}

/**
 * Merge delle categorie effettive: override per categoria → limite proprio
 * della categoria → `globalMaxChars` (`captureMaxChars`) → default. Il limite
 * globale alimentato le categorie SENZA limite proprio (file-read,
 * documentation); le categorie con limite proprio (search, exec) lo ignorano —
 * per quelle si usa `captureCategories.<cat>.maxChars`.
 */
export function resolveCategories(
  categories: Partial<Record<CaptureCategory, CategoryConfig>> | undefined,
  globalMaxChars: number | undefined,
): Record<CaptureCategory, ResolvedCategoryConfig> {
  const out = {} as Record<CaptureCategory, ResolvedCategoryConfig>;
  for (const [name, def] of Object.entries(DEFAULT_CAPTURE_CATEGORIES) as Array<
    [CaptureCategory, CategoryDefault]
  >) {
    const override = categories?.[name];
    out[name] = {
      enabled: override?.enabled ?? def.enabled,
      maxChars:
        override?.maxChars ?? def.maxChars ?? globalMaxChars ?? DEFAULT_CAPTURE_MAX_CHARS,
      tools: override?.tools ? [...override.tools] : [...def.tools],
    };
  }
  return out;
}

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
export function planApply(
  toolName: string,
  input: unknown,
  tools: readonly string[] = APPLY_TOOLS,
): string | null {
  if (!tools.includes(toolName) || !isRecord(input)) return null;
  return firstString(input, ["filePath", "path", "file"]);
}

/** Mappatura fonte-per-categoria: come `planCapture` ma per categoria (D21). */
function extractPlan(
  category: CaptureCategory,
  input: Record<string, unknown>,
): CapturePlan | null {
  switch (category) {
    case "file-read": {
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
    case "documentation": {
      const url = firstString(input, ["url", "uri", "href"]);
      if (url) return { sourceKind: "url", sourceRef: url };
      const name = firstString(input, ["name", "skill", "id"]);
      return name ? { sourceKind: "skill", sourceRef: name } : null;
    }
    case "document-search": {
      // grep/glob e search custom: il pattern (o il path) È la fonte; il
      // risultato (elenco file) è materiale testuale di contesto.
      const ref = firstString(input, ["pattern", "path", "glob"]) ?? "search";
      return { sourceKind: "text", sourceRef: ref };
    }
    case "command-exec": {
      const command = firstString(input, ["command", "cmd"]);
      if (!command) return null;
      return { sourceKind: "text", sourceRef: `cmd: ${command.slice(0, 120)}` };
    }
    case "file-modify":
      // Nessun contenuto: la categoria produce solo il marker di apply.
      return null;
  }
}

/**
 * Mappa la chiamata di un tool su una fonte usando le categorie risolte
 * (primo match sui `tools` dichiarati). `null` se nessun tool della categoria
 * corrisponde o l'input non ha un riferimento usabile. L'`enabled` NON si
 * valuta qui: è una decisione del chiamante (l'hook la applica).
 */
export function planCaptureForTool(
  toolName: string,
  input: unknown,
  categories: Record<CaptureCategory, ResolvedCategoryConfig>,
): { category: CaptureCategory; plan: CapturePlan } | null {
  if (!isRecord(input)) return null;
  for (const [category, config] of Object.entries(categories) as Array<
    [CaptureCategory, ResolvedCategoryConfig]
  >) {
    if (!config.tools.includes(toolName)) continue;
    const plan = extractPlan(category, input);
    return plan ? { category, plan } : null;
  }
  return null;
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
  /**
   * Allowlist ESPLICITA dei tool da catturare (opzione `captureTools`).
   * `null`/omessa → governano le categorie (D21): i tool delle categorie
   * abilitate sono catturati, gli altri no.
   */
  tools?: readonly string[] | null;
  /** Limite globale di caratteri per estratto: default per le categorie senza limite proprio. */
  maxChars?: number;
  /** Configurazione per categoria (enabled/maxChars/tools), in merge coi default. */
  categories?: Partial<Record<CaptureCategory, CategoryConfig>>;
  /** Log iniettabile (default: nessun output). */
  log?: (message: string, detail?: unknown) => void;
}

export interface CaptureHook {
  /** Handler dell'hook `tool.execute.after`. Non rigetta mai: gli errori finiscono nel log. */
  onToolAfter(input: unknown): void;
}

/**
 * Cattura selettiva a categorie (D21): categoria del tool → abilitazione →
 * plan della fonte → estratto limitato (limite della categoria) → filtraggio
 * segreti → `captureContent` (dedup nel core). I tool di `file-modify` marcano
 * le fonti come `applied` nella sessione e non producono contenuti. L'allowlist
 * `captureTools` (se esplicita) restringe la cattura dei contenuti; un tool
 * nell'allowlist che nessuna categoria mappa viene segnalato UNA volta.
 */
export function createCaptureHook(deps: CaptureHookDeps): CaptureHook {
  const allowlist =
    deps.tools != null && deps.tools.length > 0 ? new Set(deps.tools) : null;
  const categories = resolveCategories(deps.categories, deps.maxChars);
  const warned = new Set<string>();

  return {
    onToolAfter(input: unknown): void {
      try {
        if (!isRecord(input)) return;
        if (input["status"] !== "completed") return; // errori e interruzioni: niente
        const toolName = typeof input["tool"] === "string" ? (input["tool"] as string) : "";
        const sessionId = typeof input["sessionID"] === "string" ? (input["sessionID"] as string) : "";
        if (!toolName || !sessionId) return;

        // file-modify: non si catturano contenuti, ma una fonte letta su quel
        // path è ora "applicata" nella sessione (distinzione read vs. applied).
        // Governance della categoria, NON dell'allowlist dei contenuti.
        const fileModify = categories["file-modify"];
        if (fileModify.enabled && fileModify.tools.includes(toolName)) {
          const applyPath = planApply(toolName, input["input"], fileModify.tools);
          if (applyPath) markApplied(deps.db, sessionId, applyPath);
          return;
        }

        // Allowlist esplicita (`captureTools`): restringe la cattura contenuti.
        if (allowlist && !allowlist.has(toolName)) return;

        const mapped = planCaptureForTool(toolName, input["input"], categories);
        if (!mapped) {
          // Incoerenza esplicita (criticità 4): un tool in `captureTools` che
          // nessuna categoria mappa non svanisce in silenzio — si segnala una
          // volta per nome.
          if (allowlist && !warned.has(toolName)) {
            warned.add(toolName);
            deps.log?.(
              "brain-archive: tool in captureTools ma nessuna categoria lo mappa — non catturato",
              toolName,
            );
          }
          return;
        }
        const config = categories[mapped.category];
        if (!config.enabled) return; // categoria disattivata: scelta esplicita
        const text = extractResultText(input["result"], config.maxChars);
        if (!text) return;
        if (containsSecrets(text)) {
          deps.log?.(`brain-archive: estratto scartato (segreti) da ${toolName} ${mapped.plan.sourceRef}`);
          return;
        }
        captureContent(deps.db, {
          sessionId,
          messageId: typeof input["messageID"] === "string" ? (input["messageID"] as string) : null,
          toolCallId: typeof input["id"] === "string" ? (input["id"] as string) : null,
          toolName,
          sourceKind: mapped.plan.sourceKind,
          sourceRef: mapped.plan.sourceRef,
          ...(mapped.plan.location ? { location: mapped.plan.location } : {}),
          content: text,
        });
      } catch (err) {
        // La cattura non deve mai rompere l'esecuzione dei tool host.
        deps.log?.("brain-archive: cattura tool fallita", err);
      }
    },
  };
}