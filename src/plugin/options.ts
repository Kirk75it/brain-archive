/**
 * brain-archive — opzioni del plugin OpenCode.
 *
 * Priorità: opzioni del plugin (opencode.json / `.opencode/plugins/...`) →
 * `~/.brain/config.json` → default. Stessa filosofia del core config: una
 * config corrotta o un'opzione malformata produce un errore esplicito, mai
 * un default silenzioso.
 */
import { defaultDbPath, expandHome, loadConfig, type BrainConfig } from "../core/index.ts";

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
}

export interface ResolvedOptions {
  dbPath: string;
  budgetTokens: number;
  autoInject: boolean;
  autoReflect: boolean;
  reflectThrottleMs: number;
  /** `null` → chi risolve usa il progetto host (ctx.location). */
  project: string | null;
}

export const DEFAULT_BUDGET_TOKENS = 2000;
export const DEFAULT_REFLECT_THROTTLE_MS = 5 * 60 * 1000;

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
  };
}