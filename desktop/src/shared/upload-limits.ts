// upload-limits.ts — the phone attach cap and its sentence, shared so the PAGE can refuse an oversized file BEFORE reading
// and encoding it (2026-12-21), with the same words the computer uses when it refuses (main/upload-store.ts re-exports these).
/** The largest file a phone may attach: 25 MB (reasoning in main/upload-store.ts). */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** The phone-facing sentence when a file is over the cap. */
export const UPLOAD_TOO_LARGE_SENTENCE = 'That file is over 25 MB, the most a phone can send to the computer. Attach a smaller one.';
