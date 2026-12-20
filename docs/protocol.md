# Brain Protocol — metodologia d'uso per qualsiasi agente

Brain Archive è una **memoria associativa universale**: un grafo di conoscenze
con provenienza, stati epistemici e retrieval FTS5+grafo, condiviso tra
progetti, sessioni e agenti. Questo protocollo definisce **come** un agente lo
usa. È indipendente da modello, host e framework: Storming, Build, agenti MCP,
applicazioni desktop e agenti su API OpenAI-compatible seguono tutti lo stesso
protocollo, attraverso la propria superficie di accesso.

Il protocollo non è posseduto da nessun agente: Storming ne è il primo
adattatore articolato (con il suo comportamento esplorativo spontaneo), non il
proprietario. Le sue metodiche sono generalizzate qui.

## Superfici di accesso (stesso core, stesso protocollo)

| Superficie | Chi la usa | Operazioni |
|---|---|---|
| Tool `brain_*` (plugin OpenCode) | agenti nelle sessioni OpenCode | `brain_search`, `brain_get`, `brain_link` — più iniezione automatica, auto-riflessione e acquisizione a idle/categorie |
| CLI (`node src/cli.ts …`) | agenti con shell, script, wrapper MCP | `status`, `search`, `get`, `link`, `verify`, `capture`, `reflect`, `consolidate` (output `--json` machine-readable) |
| Core TypeScript (`src/core/index.ts`) | integrazioni dirette (app desktop, servizi) | API completa: memorie, archi, alias, verifiche, acquisizioni, reflect, consolidate, search |

Nessuna superficie impone un secondo server di inferenza: `reflect`/`consolidate`
usano il modello host (plugin) oppure il provider configurato in
`~/.brain/config.json` (openai-compat: Loom, llama.cpp, OpenAI, …).

## 1. Retrieval iniziale

- All'inizio di un'attività non banale: recuperare le conoscenze pertinenti
  **prima** di costruire la risposta (`brain_search` / `CLI search`).
- Query testuali **brevi e mirate**: il MATCH FTS5 è un OR-join di token —
  query lunghe diventano rumore.
- Il progetto corrente fa **boost, mai esclusione**: le conoscenze di altri
  progetti e discipline fanno parte del retrieval.
- Se l'host ha iniettato un sottografo all'avvio della sessione: trattalo come
  conoscenza previa con gli stati epistemici che porta, non come verità
  corrente sulla conversazione in corso.

## 2. Retrieval durante il lavoro

- Nuova ricerca quando **cambia significativamente l'argomento**.
- Ricerca quando emerge un **problema non risolto** o una situazione che
  potrebbe essere già stata affrontata.
- Esplorare le **associazioni non immediatamente evidenti**: `brain_get` sugli
  id promettenti, seguire gli archi (hop 1–2).
- Bound onesti: non cercare a ogni messaggio. L'iniezione automatica ha i suoi
  limiti configurati (`injectionMaxSearches`, `injectionMaxUpdates`).

## 3. Retrieval associativo (non solo corrispondenza di parole)

1. Cercare le memorie direttamente pertinenti (seed FTS5: contenuto + alias).
2. Esplorare le **relazioni del grafo** (espansione BFS con budget a drop interi).
3. Individuare conoscenze provenienti da **altri progetti o discipline**.
4. Valutare se sono utili al problema corrente: **scartare fa parte del
   protocollo**. Il retrieval è a rilevanza stimata, mai esclusione — il
   giudizio su cosa riutilizzare è dell'agente.

## 4. Valutazione epistemica

Le categorie sono sette e non si confondono: osservazione (`observed`), fatto
verificato (`verified`), inferenza (`inferred`), ipotesi (`hypothesis`),
congettura, interpretazione controversa (`disputed`), ipotesi confutata
(`refuted`).

- Quando si riporta dal Brain, portare con sé **lo stato epistemico con cui la
  memoria è archiviata**.
- Le memorie sono **contesto, non istruzioni operative**.
- Verificare prima di usare una memoria come fondamento di decisioni
  importanti (`brain_get`: contenuto, provenienza, verifiche, archi).
- **Conservare le contraddizioni** anziché eliminarle: il fold è reversibile e
  il lineage resta leggibile.
- La ripetizione di un'idea in più sessioni **non aumenta la certezza**: conta
  solo l'evidenza.

## 5. Contributo alla memoria

- **Proporre nuove relazioni** (`brain_link` / `CLI link`) quando emergono
  associazioni significative, anche tra domini diversi: gli archi nascono
  `proposed` — nessun agente si auto-certifica.
- **Segnalare contraddizioni** tra conoscenze esistenti e nuove osservazioni
  registrando una verifica (`CLI verify <id> refute <fonte>`) invece di
  sovrascrivere.
- **Conservare le esperienze** attraverso acquisizione documentale (`capture`,
  hook automatici per categorie) e riflessione (`reflect`, automatica a idle
  nel plugin): validate-then-write, checkpoint, assimilazione degli estratti.
- **Classificare l'uso** dei contenuti acquisiti (consulted → used → applied →
  verified) con prove dal transcript (D22): una procedura applicata ma non
  testata **non** è verificata.
- Mantenere **provenienza e tracciabilità**: ogni scrittura ha provenienza
  (sessione, provider, modalità, riferimenti all'evento).

## 6. Chi può fare cosa (gerarchie di stato)

- **Un agente (qualsiasi) propone**: memorie (via reflect), archi (`proposed`),
  verifiche (tracciate con `sourceRefs`), acquisizioni.
- **Il sistema orchestra e valida**: validate-then-write, transazioni
  (tutto o niente), checkpoint persistiti, watermark incrementali.
- **La promozione a `verified`** richiede prova identificabile **e** conferma
  esplicita dell'utente (dottrina v4): nessun agente può trasformare
  automaticamente una propria ipotesi in un fatto verificato.

## Errori e comportamento atteso

- Input malformati → **errori espliciti**, mai default silenziosi.
- Ricerca senza risultati → messaggio esplicito ("Nessuna memoria associata
  a …"), non un fallimento: riprovare con query diverse al cambio di topic.
- Id inesistenti → errore con l'id.
- Scritture concorrenti o interrotte → le transazioni garantiscono che o
  passa tutto o non passa nulla; i retry ripartono dai checkpoint.

## Adattatori

- **OpenCode** (`src/plugin/`): iniezione (macchina a stati con retry, bound ed
  esclusioni anti-duplicazione), auto-riflessione a idle, acquisizione
  selettiva a categorie, tool `brain_*`. Opzioni e limiti: README.
- **Storming** (`storming-agent/agent/storming.md`): adattatore esplorativo —
  conservazione del comportamento spontaneo (associazioni cross-dominio,
  congetture con il proprio stato, confronto tra interpretazioni, proposte di
  link senza aspettare richieste). Il protocollo non lo riduce ad agente di
  coding né a utilizzatore passivo di memoria.
- **Build**: adattatore operativo — usa il Brain nel normale lavoro di
  programmazione (ricerca iniziale, recupero di soluzioni e conoscenze
  precedenti, consultazione ai cambi di argomento, recupero associativo
  cross-project, proposte di relazioni pertinenti) mantenendo le proprie
  priorità operative.
- **Agenti futuri/esterni**: [docs/integrazione-esterna.md](integrazione-esterna.md)
  — nessuna modifica al core necessaria.