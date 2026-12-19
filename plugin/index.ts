/**
 * Parte server del plugin brain-archive per OpenCode.
 *
 * L'implementazione vive in `../src/plugin/index.ts` (unica fonte di verità,
 * type-checked dal tsconfig del repo); questo file si limita a ri-esportare
 * il default in modo che la directory sia caricabile via `plugins` in
 * `opencode.json`:
 *
 *   { "plugins": ["D:/Progetti/brain-archive/plugin"] }
 *
 * La risoluzione di `@opencode/plugin` e `node:sqlite` avviene dal repo
 * (node_modules di brain-archive): caricare la directory dal percorso del repo.
 */
export { default } from "../src/plugin/index.ts";