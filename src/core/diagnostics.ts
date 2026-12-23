/**
 * brain-archive — diagnostica best-effort degli output grezzi dei modelli.
 *
 * Gli output grezzi possono contenere transcript e materiale privato: non
 * vanno MAI su DB né log, solo su file temporanei locali, e gli stats del run
 * riportano soltanto il path. La cattura avviene esclusivamente in caso di
 * errore (troncamento rilevato dal provider, oppure output malformato
 * restituito normalmente con finish_reason=stop).
 * Criterio di pulizia: i file più vecchi di DIAG_MAX_AGE_DAYS vengono
 * eliminati a ogni nuova acquisizione; se non si verificano più errori la
 * directory può essere cancellata a mano.
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIAG_DIR = join(tmpdir(), "brain-archive-diag");
const DIAG_MAX_AGE_DAYS = 7;

/** Salva l'output grezzo su file temporaneo locale; restituisce il path, o
 *  undefined se la cattura fallisce (best-effort: la diagnostica non deve mai
 *  far fallire il run). */
export function captureRawDiagnostic(runId: number | string, text: string): string | undefined {
  try {
    mkdirSync(DIAG_DIR, { recursive: true });
    pruneDiagnostics();
    const path = join(DIAG_DIR, `raw-run-${runId}-${Date.now()}.txt`);
    writeFileSync(path, text, "utf8");
    return path;
  } catch {
    return undefined;
  }
}

/** Elimina i file diagnostici più vecchi di DIAG_MAX_AGE_DAYS (best-effort). */
export function pruneDiagnostics(): void {
  try {
    const cutoff = Date.now() - DIAG_MAX_AGE_DAYS * 86_400_000;
    for (const name of readdirSync(DIAG_DIR)) {
      try {
        const p = join(DIAG_DIR, name);
        if (statSync(p).mtimeMs < cutoff) rmSync(p);
      } catch {
        // file singolo illeggibile o già rimosso: ignorare
      }
    }
  } catch {
    // directory assente o non leggibile: ignorare
  }
}