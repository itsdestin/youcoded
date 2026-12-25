// Which licence notice a model download needs.
//  - Gemma 4 is plain Apache 2.0 (huggingface.co/google/gemma-4-E4B-it, ai.google.dev/gemma/docs/gemma_4_license), as are
//    the unsloth GGUF builds curated-models.ts offers. NOT the older "Gemma Terms of Use".
//  - UNCONFIRMED: other Gemma builds (1 to 3, added from Hugging Face). Their pages are not checked, so the wording says so.

export type GemmaNotice =
  | { kind: 'apache'; licenceUrl: string }   // confirmed above
  | { kind: 'unchecked' };                    // a Gemma build whose terms were not checked

const GEMMA_4_LICENCE_URL = 'https://ai.google.dev/gemma/docs/gemma_4_license';

/** The notice for a model repo id (e.g. "unsloth/gemma-4-E4B-it-GGUF"), or null when it is not a Gemma build. */
export function gemmaNoticeFor(repo: string): GemmaNotice | null {
  const r = repo.toLowerCase();
  if (!r.includes('gemma')) return null;
  // "gemma-4-…", "gemma4-…", "gemma_4": the Gemma 4 family only.
  if (/gemma[-_ ]?4(?![0-9])/.test(r)) return { kind: 'apache', licenceUrl: GEMMA_4_LICENCE_URL };
  return { kind: 'unchecked' };
}
