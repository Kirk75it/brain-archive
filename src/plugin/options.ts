/**
 * brain-archive — opzioni del plugin OpenCode.
 *
 * Priorità: opzioni del plugin (opencode.json / `.opencode/plugins/...`) →
 * `~/.brain/config.json` → default. Stessa filosofia del core config: una
 * config corrotta o un'opzione malformata produce un errore esplicito, mai
 * un default silenzioso.
 */
import { defaultDbPath, expandHome, loadConfig, type BrainConfig } from "../core/index.ts";
import {
  DEFAULT_CAPTURE_MAX_CHARS,
  type CaptureCategory,
  type CategoryConfig,
} from "./capture.ts";
import { DEFAULT_INJECTION_LIMITS } from "./inject-state.ts";

/** Chiavi che il plugin legge da `ctx.options` (PluginOptions è un record libero). */
export interface BrainPluginOptions {
  dbPath?: string;
  budgetTokens?: number;
  /** Iniezione del sottografo associativo al primo turno (default true). */
  autoInject?: boolean;
  /** Riflessione automatica a sessione idle (default true). */
  autoReflect?: boolean;
  /** Intervallo minimo tra due riflessioni della stessa sessione (ms, default 5 min). */
  reflectThrottleMs?: number;
  /** Override del progetto di scope (default: progetto di OpenCode). */
  project?: string;
  /** Acquisizione selettiva dei contenuti dei tool (default true, D16). */
  autoCapture?: boolean;
  /**
   * Allowlist ESPLICITA dei tool da catturare. Omessa → governano le
   * categorie di `captureCategories` (default: read, skill, webfetch, fetch).
   */
  captureTools?: string[];
  /** Limite di caratteri per estratto acquisito (default 4000). */
  captureMaxChars?: number;
  /**
   * Configurazione per categoria di acquisizione (D21): `enabled`, `maxChars`,
   * `tools` per ciascuna delle categorie note (file-read, document-search,
   * documentation, command-exec, file-modify), in merge coi default.
   */
  captureCategories?: Partial<Record<CaptureCategory, CategoryConfig>>;
  /** Retrieval associativo prima della riflessione: seed FTS massimi (default 8). */
  reflectMaxSeeds?: number;
  /** Retrieval associativo: profondità BFS sugli archi (default 2). */
  reflectMaxHops?: number;
  /** Retrieval associativo: budget token del sottografo (default 2000). */
  reflectBudgetTokens?: number;
  /** Iniezione: ricerche massime per sessione, miss inclusi (default 8). */
  injectionMaxSearches?: number;
  /** Iniezione: aggiornamenti massimi da cambio topic dopo la prima iniezione (default 2). */
  injectionMaxUpdates?: number;
}

export interface ResolvedOptions {
  dbPath: string;
  budgetTokens: number;
  autoInject: boolean;
  autoReflect: boolean;
  reflectThrottleMs: number;
  /** `null` → chi risolve usa il progetto host (ctx.location). */
  project: string | null;
  autoCapture: boolean;
  /** `null` → nessuna allowlist esplicita: governano le categorie (D21). */
  captureTools: string[] | null;
  captureMaxChars: number;
  /** Subset validato di `captureCategories` (solo le chiavi passate dall'utente). */
  captureCategories: Partial<Record<CaptureCategory, CategoryConfig>>;
  reflectMaxSeeds: number;
  reflectMaxHops: number;
  reflectBudgetTokens: number;
  injectionMaxSearches: number;
  injectionMaxUpdates: number;
}

export const DEFAULT_BUDGET_TOKENS = 2000;
export const DEFAULT_REFLECT_THROTTLE_MS = 5 * 60 * 1000;
export const DEFAULT_REFLECT_MAX_SEEDS = 8;
export const DEFAULT_REFLECT_MAX_HOPS = 2;

function requireBool(value: unknown, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`brain-archive: ${key} deve essere un booleano`);
  }
  return value;
}

function requireString(value: unknown, key: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`brain-archive: ${key} deve essere una stringa non vuota`);
  }
  return value;
}

function requireNonNegativeNumber(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`brain-archive: ${key} deve essere un numero >= 0`);
  }
  return value;
}

function requirePositiveNumber(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`brain-archive: ${key} deve essere un numero > 0`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`brain-archive: ${key} deve essere un intero > 0`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`brain-archive: ${key} deve essere un intero >= 0`);
  }
  return value;
}

function requireStringArray(value: unknown, key: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
    throw new Error(`brain-archive: ${key} deve essere un array di stringhe non vuote`);
  }
  return value as string[];
}

const CAPTURE_CATEGORY_KEYS = [
  "file-read",
  "document-search",
  "documentation",
  "command-exec",
  "file-modify",
] as const;

/**
 * Valida `captureCategories` (D21): oggetto con chiavi ⊆ categorie note e,
 * per ciascuna, `enabled` booleano, `maxChars` intero > 0, `tools` array di
 * stringhe non vuote. Ritorna il subset passato (il merge coi default vive in
 * `resolveCategories`). Mai default silenziosi: chiavi o campi malformati
 * producono errori espliciti.
 */
function requireCaptureCategories(
  value: unknown,
): Partial<Record<CaptureCategory, CategoryConfig>> {
  if (value === undefined) return {};
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("brain-archive: options.captureCategories deve essere un oggetto");
  }
  const out: Partial<Record<CaptureCategory, CategoryConfig>> = {};
  for (const [key, cfg] of Object.entries(value as Record<string, unknown>)) {
    if (!(CAPTURE_CATEGORY_KEYS as readonly string[]).includes(key)) {
      throw new Error(
        `brain-archive: options.captureCategories.${key} non è una categoria nota ` +
          `(${CAPTURE_CATEGORY_KEYS.join(", ")})`,
      );
    }
    if (cfg == null || typeof cfg !== "object" || Array.isArray(cfg)) {
      throw new Error(`brain-archive: options.captureCategories.${key} deve essere un oggetto`);
    }
    const c = cfg as Record<string, unknown>;
    const resolved: CategoryConfig = {};
    if (c["enabled"] !== undefined) {
      if (typeof c["enabled"] !== "boolean") {
        throw new Error(`brain-archive: options.captureCategories.${key}.enabled deve essere un booleano`);
      }
      resolved.enabled = c["enabled"];
    }
    if (c["maxChars"] !== undefined) {
      if (typeof c["maxChars"] !== "number" || !Number.isInteger(c["maxChars"]) || c["maxChars"] <= 0) {
        throw new Error(
          `brain-archive: options.captureCategories.${key}.maxChars deve essere un intero > 0`,
        );
      }
      resolved.maxChars = c["maxChars"];
    }
    if (c["tools"] !== undefined) {
      if (!Array.isArray(c["tools"]) || c["tools"].some((v) => typeof v !== "string" || !v.trim())) {
        throw new Error(
          `brain-archive: options.captureCategories.${key}.tools deve essere un array di stringhe non vuote`,
        );
      }
      resolved.tools = c["tools"] as string[];
    }
    out[key as CaptureCategory] = resolved;
  }
  return out;
}

/**
 * Risolve le opzioni effettive del plugin. `raw` = opzioni del plugin
 * (default `{}`), `config` = `~/.brain/config.json` già caricato (default:
 * `loadConfig()` — può lanciare su config corrotta, e va così).
 */
export function resolveOptions(
  raw: BrainPluginOptions = {},
  config: BrainConfig = loadConfig(),
): ResolvedOptions {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("brain-archive: options deve essere un oggetto");
  }
  const dbPathRaw =
    requireString(raw.dbPath, "options.dbPath") ?? requireString(config.dbPath, "config.dbPath");
  const budget =
    requirePositiveNumber(raw.budgetTokens, "options.budgetTokens") ??
    requirePositiveNumber(config.budgetTokens, "config.budgetTokens");
  return {
    dbPath: expandHome(dbPathRaw ?? defaultDbPath()),
    budgetTokens: budget ?? DEFAULT_BUDGET_TOKENS,
    autoInject: requireBool(raw.autoInject, "options.autoInject") ?? true,
    autoReflect: requireBool(raw.autoReflect, "options.autoReflect") ?? true,
    reflectThrottleMs:
      requireNonNegativeNumber(raw.reflectThrottleMs, "options.reflectThrottleMs") ??
      DEFAULT_REFLECT_THROTTLE_MS,
    project: requireString(raw.project, "options.project") ?? null,
    autoCapture: requireBool(raw.autoCapture, "options.autoCapture") ?? true,
    captureTools: requireStringArray(raw.captureTools, "options.captureTools") ?? null,
    captureMaxChars:
      requirePositiveInteger(raw.captureMaxChars, "options.captureMaxChars") ??
      DEFAULT_CAPTURE_MAX_CHARS,
    captureCategories: requireCaptureCategories(raw.captureCategories),
    reflectMaxSeeds:
      requirePositiveInteger(raw.reflectMaxSeeds, "options.reflectMaxSeeds") ??
      DEFAULT_REFLECT_MAX_SEEDS,
    reflectMaxHops:
      requireNonNegativeInteger(raw.reflectMaxHops, "options.reflectMaxHops") ??
      DEFAULT_REFLECT_MAX_HOPS,
    reflectBudgetTokens:
      requirePositiveInteger(raw.reflectBudgetTokens, "options.reflectBudgetTokens") ??
      DEFAULT_BUDGET_TOKENS,
    injectionMaxSearches:
      requirePositiveInteger(raw.injectionMaxSearches, "options.injectionMaxSearches") ??
      DEFAULT_INJECTION_LIMITS.maxSearches,
    injectionMaxUpdates:
      requirePositiveInteger(raw.injectionMaxUpdates, "options.injectionMaxUpdates") ??
      DEFAULT_INJECTION_LIMITS.maxUpdates,
  };
}