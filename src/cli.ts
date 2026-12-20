#!/usr/bin/env node
/**
 * brain-archive — CLI (Fase 2).
 *
 * Uso autonomo rispetto all'integrazione: stesso core del plugin, resolved
 * provider via `--provider`/config/esplicito. Comandi: status, search, get,
 * link, reflect, consolidate, help.
 *
 * Testabile in-process: `runCli(argv, deps)` con deps.db/provider/io
 * iniettabili (vedi tests/cli.test.ts). L'entrypoint reale è attivato solo
 * quando il modulo è il programma principale.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { BrainDb } from "./core/schema.ts";
import { openBrain } from "./core/schema.ts";
import type { LlmProvider } from "./core/provider.ts";
import { resolveProvider } from "./core/provider.ts";
import type { BrainConfig } from "./core/config.ts";
import { defaultDbPath, expandHome, loadConfig } from "./core/config.ts";
import type { MemoryKind } from "./core/types.ts";
import {
  archiveStats,
  captureContent,
  createEdge,
  getMemory,
  listAliases,
  listEdges,
  listVerifications,
  recordVerification,
  searchSubgraph,
  renderSubgraph,
  reflect,
  consolidate,
  type Episode,
} from "./core/index.ts";

export interface CliDeps {
  db?: BrainDb;
  provider?: LlmProvider;
  config?: BrainConfig | null;
  configPath?: string;
  io?: {
    out: (s: string) => void;
    err: (s: string) => void;
  };
  /** Lettura stdin (default: process.stdin). Solo per `--transcript -`. */
  readStdin?: () => Promise<string>;
}

interface ParsedArgs {
  command: string | null;
  positional: string[];
  flags: Map<string, string>;
  booleans: Set<string>;
}

const BOOLEAN_FLAGS = new Set(["json", "include-inactive", "help"]);

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { command: null, positional: [], flags: new Map(), booleans: new Set() };
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === "--") {
      parsed.positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith("--")) {
      const body = tok.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        parsed.flags.set(body.slice(0, eq), body.slice(eq + 1));
      } else if (BOOLEAN_FLAGS.has(body)) {
        parsed.booleans.add(body);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new UsageError(`flag --${body} richiede un valore`);
        }
        parsed.flags.set(body, next);
        i += 1;
      }
    } else if (parsed.command === null) {
      parsed.command = tok;
    } else {
      parsed.positional.push(tok);
    }
    i += 1;
  }
  return parsed;
}

class UsageError extends Error {}

function flag(args: ParsedArgs, name: string): string | undefined {
  return args.flags.get(name);
}

function bool(args: ParsedArgs, name: string): boolean {
  return args.booleans.has(name);
}

function intFlag(args: ParsedArgs, name: string, def: number): number {
  const raw = flag(args, name);
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`--${name}: atteso intero positivo, ricevuto "${raw}"`);
  }
  return n;
}

const USAGE = `brain-archive — memoria associativa cross-sessione

Uso: brain <command> [opzioni]

Comandi:
  status                          statistiche del brain
  search <query...>               retrieval: seed FTS5 + espansione BFS
  get <id>                        memoria, alias, archi, verifiche
  link <daId> <aId> <relation...> crea un arco proposed
  verify <id> <verdict> <refs...> registra una verifica (confirm|refute|update)
  capture                         acquisisce un contenuto documentale per la riflessione
  reflect                         pass di riflessione su un transcript
  consolidate                     pass di consolidamento su una fonte
  help                            questo testo

Opzioni globali:
  --db <path>                     DB da usare (default: config o ~/.brain/brain.db)
  --json                          output JSON

search:   --project <p> --seeds <n> --hops <n> --budget <n>
          --kinds <a,b> --include-inactive
verify:   --run <id>
capture:  --session <s> --tool <t> --kind <file|skill|url|text> --ref <r>
          [--location <l>] [--message <id>] [--tool-call <id>] --content <testo|->
reflect:  --session <s> --transcript <file|-> [--project <p>] [--repo <r>]
          [--domain <d>] [--mode auto|manual] [--context <n>]
consolidate: --session <s> --episodes <file> [--project <p>] [--repo <r>]
          [--domain <d>] [--mode auto|manual] [--context <n>]

Provider: usato da reflect/consolidate. Risoluzione: provider esplicito →
config (~/.brain/config.json) → modello host (via integrazione). La CLI usa
config; per Loom/llama.cpp configurare un provider openai-compat.`;

async function readTranscript(spec: string, deps: CliDeps): Promise<string> {
  if (spec === "-") {
    if (deps.readStdin) return deps.readStdin();
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  try {
    return readFileSync(spec, "utf8");
  } catch {
    throw new UsageError(`impossibile leggere il transcript: ${spec}`);
  }
}

function readEpisodes(spec: string): Episode[] {
  let text: string;
  try {
    text = readFileSync(spec, "utf8");
  } catch {
    throw new UsageError(`impossibile leggere il file episodi: ${spec}`);
  }
  const trimmed = text.trim();
  if (!trimmed) throw new UsageError(`file episodi vuoto: ${spec}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // fallback: JSONL (una riga = un episodio)
    parsed = trimmed
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l, i) => {
        try {
          return JSON.parse(l);
        } catch {
          throw new UsageError(`riga ${i + 1} del file episodi non è JSON valido: ${spec}`);
        }
      });
  }
  if (!Array.isArray(parsed)) {
    throw new UsageError(`episodi: atteso un array JSON (o JSONL) in ${spec}`);
  }
  return parsed as Episode[];
}

function openDbFromArgs(args: ParsedArgs, deps: CliDeps): BrainDb {
  if (deps.db) return deps.db;
  const dbFlag = flag(args, "db");
  if (dbFlag) return openBrain(expandHome(dbFlag));
  const config = deps.config ?? loadConfig(deps.configPath);
  const dbPath = config?.dbPath ? expandHome(config.dbPath) : defaultDbPath();
  return openBrain(dbPath);
}

function resolveCliProvider(args: ParsedArgs, deps: CliDeps): LlmProvider {
  if (deps.provider) return deps.provider;
  if (flag(args, "provider") === "host") {
    throw new UsageError(
      "--provider host: il modello host è iniettabile solo dall'integrazione (plugin), non dalla CLI. " +
        "Configura un provider openai-compat in ~/.brain/config.json.",
    );
  }
  const config = deps.config ?? loadConfig(deps.configPath);
  const choice = resolveProvider({ config });
  return choice.provider;
}

function printMemory(db: BrainDb, id: string, asJson: boolean, io: NonNullable<CliDeps["io"]>): void {
  const m = getMemory(db, id);
  if (!m) throw new UsageError(`memoria inesistente: ${id}`);
  const aliases = listAliases(db, id);
  const edges = listEdges(db, id);
  const verifications = listVerifications(db, id);
  if (asJson) {
    io.out(JSON.stringify({ memory: m, aliases, edges, verifications }, null, 2));
    return;
  }
  const meta = [m.kind, m.epistemic, m.lifecycle !== "active" ? m.lifecycle : null, m.project]
    .filter((v) => v != null)
    .join(", ");
  io.out(`[${m.id} | ${meta}]`);
  io.out(m.content);
  if (m.tags.length > 0) io.out(`tags: ${m.tags.join(", ")}`);
  if (aliases.length > 0) io.out(`alias: ${aliases.map((a) => a.text).join(", ")}`);
  if (edges.length > 0) {
    io.out("archi:");
    for (const e of edges) io.out(`  ${e.fromId} -${e.relation}-> ${e.toId} [${e.status}]`);
  }
  if (verifications.length > 0) {
    io.out("verifiche:");
    for (const v of verifications) {
      io.out(`  ${v.id} ${v.verdict} (${v.sourceRefs.join(", ")})`);
    }
  }
  io.out(`provenance: ${JSON.stringify(m.provenance)}`);
}

/**
 * Esegue la CLI. Ritorna l'exit code: 0 ok, 1 errore runtime, 2 uso.
 * Le dipendenze (db, provider, config, io) sono iniettabili per i test.
 */
export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const io = deps.io ?? {
    out: (s: string) => console.log(s),
    err: (s: string) => console.error(s),
  };
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const asJson = bool(args, "json");

  if (args.command === null || args.command === "help") {
    io.out(USAGE);
    return args.command === null ? 2 : 0;
  }

  let db: BrainDb;
  try {
    db = openDbFromArgs(args, deps);
  } catch (err) {
    io.err(`db: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  try {
    switch (args.command) {
      case "status": {
        const stats = archiveStats(db);
        if (asJson) {
          io.out(JSON.stringify(stats, null, 2));
          return 0;
        }
        io.out(`memorie: ${stats.memories} (attive ${stats.activeMemories}, superseded ${stats.supersededMemories}, merged ${stats.mergedMemories})`);
        io.out(`archi: ${stats.edges} (proposed ${stats.proposedEdges}, supported ${stats.supportedEdges})`);
        io.out(`alias: ${stats.aliases} — verifiche: ${stats.verifications} — fonti: ${stats.sources} — run: ${stats.runs}`);
        if (stats.lastRunAt != null) {
          io.out(`ultimo run: ${new Date(stats.lastRunAt).toISOString()}`);
        }
        return 0;
      }
      case "search": {
        const query = args.positional.join(" ").trim();
        if (!query) throw new UsageError("search: query mancante");
        const kindsRaw = flag(args, "kinds");
        const sub = searchSubgraph(db, {
          query,
          ...(flag(args, "project") ? { project: flag(args, "project")! } : {}),
          maxSeeds: intFlag(args, "seeds", 8),
          maxHops: intFlag(args, "hops", 2),
          budgetTokens: intFlag(args, "budget", 2000),
          ...(kindsRaw
            ? { kinds: kindsRaw.split(",").map((k) => k.trim()).filter(Boolean) as MemoryKind[] }
            : {}),
          includeInactive: bool(args, "include-inactive"),
        });
        if (asJson) {
          io.out(
            JSON.stringify(
              {
                query,
                seeds: sub.seeds.map((s) => ({ memory: s.memory, score: s.score, via: s.via })),
                expanded: sub.expanded,
                edges: sub.edges,
                hopOf: Object.fromEntries(sub.hopOf),
                tokenEstimate: sub.tokenEstimate,
                truncated: sub.truncated,
              },
              null,
              2,
            ),
          );
          return 0;
        }
        io.out(renderSubgraph(sub, { query }));
        return 0;
      }
      case "get": {
        const id = args.positional[0];
        if (!id) throw new UsageError("get: id mancante");
        printMemory(db, id, asJson, io);
        return 0;
      }
      case "link": {
        const [fromId, toId, ...relationTokens] = args.positional;
        if (!fromId || !toId) throw new UsageError("uso: link <daId> <aId> <relation...>");
        const relation = relationTokens.join(" ").trim();
        if (!relation) throw new UsageError("link: relation mancante");
        if (!getMemory(db, fromId)) throw new UsageError(`memoria inesistente: ${fromId}`);
        if (!getMemory(db, toId)) throw new UsageError(`memoria inesistente: ${toId}`);
        const edge = createEdge(db, {
          fromId,
          toId,
          relation,
          provenance: {
            sessionId: "cli",
            sourceRefs: [`cli:${Date.now()}`],
            mode: "manual",
            provider: "cli",
            capturedAt: Date.now(),
          },
        });
        io.out(`${edge.id}: ${edge.fromId} -${edge.relation}-> ${edge.toId} [${edge.status}]`);
        return 0;
      }
      case "verify": {
        const [id, verdict, ...sourceRefs] = args.positional;
        if (!id || !verdict) {
          throw new UsageError("uso: verify <id> <confirm|refute|update> <sourceRef...>");
        }
        if (verdict !== "confirm" && verdict !== "refute" && verdict !== "update") {
          throw new UsageError(`verify: verdict deve essere confirm|refute|update, ricevuto "${verdict}"`);
        }
        if (sourceRefs.length === 0) {
          throw new UsageError("verify: almeno una sourceRef è obbligatoria (prova del verdetto)");
        }
        const result = recordVerification(db, {
          memoryId: id,
          verdict,
          sourceRefs,
          ...(flag(args, "run") ? { runId: flag(args, "run")! } : {}),
        });
        if (asJson) {
          io.out(JSON.stringify(result, null, 2));
          return 0;
        }
        io.out(`${result.verification.id}: ${id} ${verdict} → epistemic ${result.memory.epistemic}`);
        return 0;
      }
      case "capture": {
        const session = flag(args, "session");
        if (!session) throw new UsageError("capture: --session obbligatorio");
        const tool = flag(args, "tool");
        if (!tool) throw new UsageError("capture: --tool obbligatorio");
        const kind = flag(args, "kind");
        if (kind !== "file" && kind !== "skill" && kind !== "url" && kind !== "text") {
          throw new UsageError("capture: --kind deve essere file|skill|url|text");
        }
        const ref = flag(args, "ref");
        if (!ref) throw new UsageError("capture: --ref obbligatorio (path, id skill o URL della fonte)");
        const contentSpec = flag(args, "content");
        if (contentSpec === undefined) throw new UsageError("capture: --content <testo|-> obbligatorio");
        const content = contentSpec === "-" ? await readTranscript("-", deps) : contentSpec;
        if (!content.trim()) throw new UsageError("capture: --content vuoto");
        const result = captureContent(db, {
          sessionId: session,
          toolName: tool,
          sourceKind: kind,
          sourceRef: ref,
          ...(flag(args, "location") ? { location: flag(args, "location")! } : {}),
          ...(flag(args, "message") ? { messageId: flag(args, "message")! } : {}),
          ...(flag(args, "tool-call") ? { toolCallId: flag(args, "tool-call")! } : {}),
          content,
        });
        if (asJson) {
          io.out(JSON.stringify(result, null, 2));
          return 0;
        }
        io.out(`${result.id}${result.duplicate ? " (duplicate: contenuto già acquisito)" : ""}`);
        return 0;
      }
      case "reflect": {
        const session = flag(args, "session");
        if (!session) throw new UsageError("reflect: --session obbligatorio");
        const transcriptSpec = flag(args, "transcript");
        if (!transcriptSpec) throw new UsageError("reflect: --transcript <file|-> obbligatorio");
        const mode = flag(args, "mode") ?? "manual";
        if (mode !== "auto" && mode !== "manual") {
          throw new UsageError(`reflect: --mode deve essere auto|manual, ricevuto "${mode}"`);
        }
        const transcript = await readTranscript(transcriptSpec, deps);
        const provider = resolveCliProvider(args, deps);
        const result = await reflect(db, provider, {
          sessionId: session,
          transcript,
          mode,
          ...(flag(args, "project") ? { project: flag(args, "project")! } : {}),
          ...(flag(args, "repo") ? { repo: flag(args, "repo")! } : {}),
          ...(flag(args, "domain") ? { domain: flag(args, "domain")! } : {}),
          contextLimit: intFlag(args, "context", 8),
        });
        if (asJson) {
          io.out(JSON.stringify(result, null, 2));
          return 0;
        }
        io.out(`run ${result.runId}: ${result.stats.memoriesCreated} memorie, ${result.stats.edgesProposed} archi, ${result.stats.aliasesAdded} alias`);
        for (const m of result.memories) io.out(`  [${m.id}] ${m.kind}/${m.epistemic}: ${m.content}`);
        return 0;
      }
      case "consolidate": {
        const session = flag(args, "session");
        if (!session) throw new UsageError("consolidate: --session obbligatorio");
        const episodesSpec = flag(args, "episodes");
        if (!episodesSpec) throw new UsageError("consolidate: --episodes <file> obbligatorio");
        const mode = flag(args, "mode") ?? "auto";
        if (mode !== "auto" && mode !== "manual") {
          throw new UsageError(`consolidate: --mode deve essere auto|manual, ricevuto "${mode}"`);
        }
        const episodes = readEpisodes(episodesSpec);
        const provider = resolveCliProvider(args, deps);
        const result = await consolidate(db, provider, {
          sessionId: session,
          episodes,
          mode,
          ...(flag(args, "project") ? { project: flag(args, "project")! } : {}),
          ...(flag(args, "repo") ? { repo: flag(args, "repo")! } : {}),
          ...(flag(args, "domain") ? { domain: flag(args, "domain")! } : {}),
          contextLimit: intFlag(args, "context", 20),
        });
        if (result.outcome === "noop") {
          if (asJson) {
            io.out(JSON.stringify(result, null, 2));
          } else {
            io.out(`noop: nessun episodio nuovo per la fonte ${session} (watermark ${result.watermarkFrom})`);
          }
          return 0;
        }
        if (asJson) {
          io.out(JSON.stringify(result, null, 2));
          return 0;
        }
        io.out(
          `run ${result.runId}: ${result.stats.experiences} esperienze, ${result.stats.knowledge} conoscenze, ${result.stats.folds} fold (watermark ${result.watermarkFrom} → ${result.watermarkTo})`,
        );
        for (const m of result.knowledge) io.out(`  [${m.id}] knowledge: ${m.content}`);
        return 0;
      }
      default:
        io.err(`comando sconosciuto: ${args.command}`);
        io.out(USAGE);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(err.message);
      return 2;
    }
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

// Entrypoint: attivo solo quando questo modulo è il programma principale.
const invokedDirectly =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}