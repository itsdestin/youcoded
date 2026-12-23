// fs:read-head: hands the renderer the first bytes of any file so a composer attachment tile can preview it.
//
// SECURITY: it returns file contents and is reachable from a remote browser, so main clamps every request to
// READ_HEAD_MAX_BYTES, refuses secret locations (isSensitivePath) and relative paths. NOT roots-gated, unlike
// artifacts:read-binary: the composer attaches whatever the OS file dialog picked.

/** Hard cap on bytes a single head read may return, whatever was requested. */
export const READ_HEAD_MAX_BYTES = 4096;
/** What a preview tile asks for — enough for a heading, a paragraph, a list. */
export const READ_HEAD_DEFAULT_BYTES = 600;

export type ReadHeadResult =
  | { ok: true; text: string; truncated: boolean }
  // 'no path', 'not-allowed' (sensitive), 'orphan' (ENOENT), 'not-a-file', 'binary' (NUL), or the real fs error.
  | { ok: false; error: string };

/** Clamp into [1, READ_HEAD_MAX_BYTES]; non-numbers get the default. */
export function clampHeadBytes(requested: unknown): number {
  const n = typeof requested === 'number' && Number.isFinite(requested)
    ? Math.floor(requested)
    : READ_HEAD_DEFAULT_BYTES;
  return Math.min(READ_HEAD_MAX_BYTES, Math.max(1, n));
}

/** UTF-8 decode a head slice; a truncated read's trailing U+FFFD is the cut, so it is dropped. */
export function decodeHead(bytes: Uint8Array, truncated: boolean): string {
  let text = new TextDecoder('utf-8').decode(bytes);
  if (truncated) text = text.replace(/�$/, '');
  return text;
}
