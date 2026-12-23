// The phone attach cap and its sentence, shared so the PAGE can refuse an oversized file before reading and encoding it,
// with the computer's words (main/upload-store.ts re-exports these).
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** The phone-facing sentence when a file is over the cap. */
export const UPLOAD_TOO_LARGE_SENTENCE = 'That file is over 25 MB, the most a phone can send to the computer. Attach a smaller one.';
