/**
 * brain-archive — superficie pubblica del core (host-agnostic).
 * CLI (Fase 2) e plugin OpenCode (Fase 3) consumano da qui.
 */
export * from "./types.ts";
export { openBrain, migrate, allocateId, MIGRATIONS, SCHEMA_VERSION } from "./schema.ts";
export type { BrainDb } from "./schema.ts";
export * from "./memories.ts";
export * from "./edges.ts";
export * from "./graph.ts";
export * from "./aliases.ts";
export * from "./verifications.ts";
export * from "./tokens.ts";
export * from "./search.ts";
export * from "./acquisition.ts";
export * from "./provider.ts";
export * from "./config.ts";
export * from "./doctrine.ts";
export * from "./runs.ts";
export * from "./reflect.ts";
export * from "./consolidate.ts";
export * from "./stats.ts";