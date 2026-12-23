// Preview ceilings for a file opened from a PHONE over remote access: smaller than the desktop's, because it is one
// download held as base64 and bytes in a browser tab. Above them the host answers
// `{ ok: false, error: 'too-large', sizeBytes }` and the phone offers Download instead.
// Shared by the host (remote-server.ts) and the workbench mock.
import { formatBytes } from './format-bytes';

export const REMOTE_TEXT_PREVIEW_MAX_BYTES = 1 * 1024 * 1024;
export const REMOTE_BINARY_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

/** "24.0 MB", "812 KB", "3 B" — for the too-big card and the download row. */
export function formatFileSize(bytes: number): string {
  // 1000-based; trimZero so a limit reads "10 MB" while a measurement keeps a decimal.
  return formatBytes(bytes, { kbDecimals: 0, trimZero: true });
}
