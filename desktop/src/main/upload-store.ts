// Where a phone's attached files land, how big they may be, and the old-file sweep. The folder is in the OS
// temp folder, never inside a project.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isPastedTextPath } from '../shared/pasted-text';

/** The temp folder a phone's uploads are written to (and the one folder, outside every project, a phone may preview). */
const UPLOAD_DIR_NAME = 'claude-desktop-uploads';
export const uploadDir = (): string => path.join(os.tmpdir(), UPLOAD_DIR_NAME);

/** Largest phone attachment (shared/upload-limits.ts, which the phone's page also checks). Keeps the base64
 *  form inside the socket's frame limit. */
export { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE } from '../shared/upload-limits';

/** Cap on the whole folder, so per-file uploads cannot fill the disk. */
export const MAX_UPLOAD_FOLDER_BYTES = 200 * 1024 * 1024;
export const UPLOAD_FOLDER_FULL_SENTENCE = 'The computer’s space for attachments is full right now. Try again in a little while, or attach fewer files.';

/** Total size of the regular files directly inside the upload folder. */
export async function uploadFolderBytes(dir = uploadDir()): Promise<number> {
  let total = 0;
  for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) {
    const st = await fs.promises.lstat(path.join(dir, name)).catch(() => null);
    if (st?.isFile()) total += st.size;
  }
  return total;
}

const UPLOAD_MAX_AGE_MS = 3600_000;
/** A pasted-text upload is the person's own words, maybe still waiting in an unsent draft. */
const PASTED_MAX_AGE_MS = 30 * 24 * 3600_000;

/** A file name that is safe to use inside the upload folder: no separators, no control characters, bounded. */
export function sanitizeUploadName(raw: unknown): string {
  // eslint-disable-next-line no-control-regex
  const replaced = String(raw || 'upload').replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200);
  // Linux and macOS cap names at 255 BYTES: trim to 200 bytes without splitting a character.
  let cleaned = '';
  let bytes = 0;
  for (const ch of replaced) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > 200) break;
    cleaned += ch;
    bytes += n;
  }
  return cleaned || 'upload';
}

/**
 * Delete files in `dir` (the upload folder, and nothing else) not modified for `maxAgeMs`. Only regular files directly
 * inside `dir` are touched: a link, a folder or anything below one is left alone, so pointing this at the wrong
 * place cannot reach outside it. Never throws. Returns how many files it removed.
 */
export async function sweepOldUploads(dir = uploadDir(), maxAgeMs = UPLOAD_MAX_AGE_MS, now = Date.now()): Promise<number> {
  let removed = 0;
  let names: string[];
  try { names = await fs.promises.readdir(dir); } catch { return 0; }
  for (const name of names) {
    try {
      const full = path.join(dir, name);
      const st = await fs.promises.lstat(full);
      if (st.isFile() && now - st.mtimeMs > (isPastedTextPath(name) ? PASTED_MAX_AGE_MS : maxAgeMs)) { await fs.promises.unlink(full); removed++; }
    } catch { /* already gone, or not ours to remove */ }
  }
  return removed;
}
