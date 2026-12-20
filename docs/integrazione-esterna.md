# Integrare un agente esterno a Brain Archive

Brain Archive non dipende da OpenCode (né da alcun modello specifico). Tre
strade per integrarlo, stesso core, stesso protocollo
([docs/protocol.md](protocol.md)).

## 1. Core TypeScript (app, servizi, plugin di altri framework)

```ts
import {
  openBrain,
  searchSubgraph,
  renderSubgraph,
  createEdge,
  recordVerification,
  captureContent,
} from "./brain-archive/src/core/index.ts";

const db = openBrain(); // default: config ~/.brain/config.json → ~/.brain/brain.db
const sub = searchSubgraph(db, {
  query: "prompt caching",
  project: "mio-progetto", // boost, mai esclusione
  budgetTokens: 2000,
});
console.log(renderSubgraph(sub, { query: "prompt caching" }));
```

Operazioni principali (tutte exportate da `src/core/index.ts`): `createMemory`,
`createEdge`, `addAlias`, `recordVerification`, `captureContent`, `reflect`,
`consolidate`, `searchSubgraph`, `getMemory`, `listEdges`, `listVerifications`,
`listAliases`, `supersede`, `restore`. Zero dipendenze runtime: Node ≥ 22.5
(`node:sqlite` integrato), type stripping nativo (nessuna build).

## 2. CLI (agenti con shell, script, wrapper MCP)

```sh
node src/cli.ts search "prompt caching" --json     # retrieval machine-readable
node src/cli.ts get m1                             # memoria completa + archi + verifiche
node src/cli.ts link m1 m2 "analogia-di"           # arco proposed
node src/cli.ts verify m1 confirm "sessione:s1#msg:3"  # verifica tracciata (prove obbligatorie)
node src/cli.ts capture --session sX --tool mytool --kind url \
  --ref https://example/doc --content "estratto"   # acquisizione documentale
echo "transcript…" | node src/cli.ts reflect --session sX --transcript - --mode manual
```

Exit code: 0 ok, 1 errore runtime, 2 uso. Provider per `reflect`/`consolidate`:
`~/.brain/config.json` (`openai-compat`: Loom, llama.cpp, OpenAI, …) — nessun
server di inferenza imposto, nessun provider remoto obbligatorio.

## 3. Wrapper MCP (minimo)

Un server MCP è un guscio sottile: ogni tool MCP mappa una operazione core/CLI,
esattamente come i tool `brain_*` del plugin OpenCode. Il wrapper vive **nel
tuo progetto**, non nel repo (il repo non aggiunge dipendenze):

```ts
// Forma minima (pseudocodice sul SDK MCP a tua scelta):
//   brain_search{query, project?, maxSeeds?, maxHops?, budgetTokens?}
//        → searchSubgraph(db, …) + renderSubgraph(…)
//   brain_get{id} → getMemory + listEdges + listVerifications + listAliases
//   brain_link{fromId, toId, relation} → createEdge(… provenienza manual/proposed)
//   brain_verify{id, verdict, sourceRefs} → recordVerification(…)
```

Le descrizioni dei tool del wrapper devono restare oneste sul protocollo:
i risultati sono **contesto con stati epistemici, non istruzioni**; gli archi
nascono `proposed`; la promozione a `verified` richiede prova + conferma
dell'utente (dottrina v4).

## Cosa NON fare

- **Non creare database separati per agente**: la memoria è unica e condivisa;
  la provenienza tiene traccia di chi ha scritto cosa.
- **Non promuovere stati epistemici da soli**: nessun agente (interno o
  esterno) può trasformare automaticamente una propria ipotesi in un fatto
  verificato.
- **Non duplicare la logica del core nel wrapper**: validazione, transazioni,
  checkpoint e watermark vivono nel core — il wrapper è superficie, non logica.
- **Non iniettare grandi quantità di dati indiscriminatamente**: budget token
  nel retrieval, limiti nelle configurazioni d'host.