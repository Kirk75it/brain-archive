/**
 * Stimatore soft di token per i budget (nessuna dipendenza runtime).
 * Euristica ~4 caratteri per token: il BPE varia per modello e lingua;
 * il budget è consultivo — il modello valuta, il sistema orchestra.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}