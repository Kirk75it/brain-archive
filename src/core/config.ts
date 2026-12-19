/**
 * brain-archive — configurazione (~/.brain/config.json).
 *
 * File opzionale e minimale:
 * ```json
 * {
 *   "provider": { "type": "openai-compat", "baseUrl": "http://localhost:8000/v1",
 *                 "apiKey": "...", "model": "..." },
 *   "dbPath": "~/.brain/brain.db",
 *   "budgetTokens": 2000
 * }
 * ```
 * Assente → defaults. Il core non legge variabili d'ambiente: la CLI (o
 * l'integrazione) risolve `apiKey` da config o env e la passa al provider.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ProviderConfig {
  type: "openai-compat";
  baseUrl: string;
  apiKey?: string;
  model: string;
}

export interface BrainConfig {
  provider?: ProviderConfig;
  /** Default: `~/.brain/brain.db` (il `~` viene espanso da chi lo usa). */
  dbPath?: string;
  /** Budget token di default per il retrieval (default core: 2000). */
  budgetTokens?: number;
}

export function defaultConfigPath(): string {
  return join(homedir(), ".brain", "config.json");
}

export function defaultDbPath(): string {
  return join(homedir(), ".brain", "brain.db");
}

/** Espande un `~` iniziale (es. `dbPath` in config). */
export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Carica la config da `path` (default `~/.brain/config.json`). File assente →
 * `{}`. JSON malformato o forma inattesa → errore con il percorso (mai defaults
 * silenziosi su una config corrotta).
 */
export function loadConfig(path?: string): BrainConfig {
  const p = path ?? defaultConfigPath();
  if (!existsSync(p)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new Error(
      `config: JSON non valido in ${p}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`config: atteso un oggetto JSON in ${p}`);
  }
  const cfg = parsed as Record<string, unknown>;
  const provider = cfg["provider"];
  if (provider !== undefined) {
    if (provider == null || typeof provider !== "object" || Array.isArray(provider)) {
      throw new Error(`config: provider deve essere un oggetto in ${p}`);
    }
    const pr = provider as Record<string, unknown>;
    if (pr["type"] !== "openai-compat") {
      throw new Error(
        `config: provider.type non supportato: ${String(pr["type"])} (atteso "openai-compat")`,
      );
    }
    if (typeof pr["baseUrl"] !== "string" || !pr["baseUrl"]) {
      throw new Error(`config: provider.baseUrl mancante o non valido in ${p}`);
    }
    if (typeof pr["model"] !== "string" || !pr["model"]) {
      throw new Error(`config: provider.model mancante o non valido in ${p}`);
    }
    if (pr["apiKey"] !== undefined && typeof pr["apiKey"] !== "string") {
      throw new Error(`config: provider.apiKey deve essere una stringa in ${p}`);
    }
  }
  if (cfg["dbPath"] !== undefined && typeof cfg["dbPath"] !== "string") {
    throw new Error(`config: dbPath deve essere una stringa in ${p}`);
  }
  if (cfg["budgetTokens"] !== undefined && typeof cfg["budgetTokens"] !== "number") {
    throw new Error(`config: budgetTokens deve essere un numero in ${p}`);
  }
  return cfg as unknown as BrainConfig;
}