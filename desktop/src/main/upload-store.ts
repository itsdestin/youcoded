// Where a phone's attached files land, how big they may be, and the old-file sweep. The folder is in the OS
// temp folder, never inside a project.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensurePrivateTempDir } from './private-temp-dir';
import { clampUploadName } from '../shared/upload-name';

/** The temp folder a phone's uploads are written to (and the one folder, outside every project, a phone may preview). */
const UPLOAD_DIR_NAME = 'claude-desktop-uploads';
export const uploadDir = (): string => path.join(os.tmpdir(), UPLOAD_DIR_NAME);

/** Largest phone attachment (shared/upload-limits.ts, which the phone's page also checks). Keeps the base64
 *  form inside the socket's frame limit. */
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE } from '../shared/upload-limits';
export { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE };

/** Cap on the whole folder, so per-file uploads cannot fill the disk. */
export const MAX_UPLOAD_FOLDER_BYTES = 200 * 1024 * 1024;
export const UPLOAD_FOLDER_FULL_SENTENCE = 'The computer’s space for attachments is full right now. Try again in a little while, or attach fewer files.';

/** Total size of the regular files directly inside the upload folder. */
async function uploadFolderBytes(dir = uploadDir()): Promise<number> {
  let total = 0;
  for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) {
    const st = await fs.promises.lstat(path.join(dir, name)).catch(() => null);
    if (st?.isFile()) total += st.size;
  }
  return total;
}

const UPLOAD_MAX_AGE_MS = 3600_000;

/** A file name that is safe to use inside the upload folder: no separators, no control characters, bounded. */
export function sanitizeUploadName(raw: unknown): string {
  // WHY the shared clamp (watching deck W-13): by bytes (master's own byte-trim fix for the same bug is replaced by this one shared clamp; the function stays exported for its test), so a long CJK name cannot exceed the file system's 255-byte limit
  return clampUploadName(raw);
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
      if (st.isFile() && now - st.mtimeMs > maxAgeMs) { await fs.promises.unlink(full); removed++; }
    } catch { /* already gone, or not ours to remove */ }
  }
  return removed;
}

/**
 * Write one attachment into the upload folder: the ONE place both a phone's `file:upload` and a watching device's upload (mesh watch-put) end up, so the size cap, the owner-only folder, the
 * folder ceiling (with its sweep) and the 0600 mode can never differ between them (Destin, watching deck W-13, 2026-12-07: full parity). Answers the path, or a sentence to show; writes nothing on a refusal.
 */
export async function storeUpload(name: unknown, buffer: Buffer): Promise<{ path: string } | { error: string }> {
  if (buffer.length > MAX_UPLOAD_BYTES) return { error: UPLOAD_TOO_LARGE_SENTENCE };
  const dir = uploadDir();
  try {
    // Owner-only folder; refused (upload fails, nothing written) if someone else owns it.
    await ensurePrivateTempDir(dir);
    // WHY (2026-10-01 one-core R3-SEC review): a ceiling on the whole folder, after an inline sweep of old files.
    if ((await uploadFolderBytes(dir)) + buffer.length > MAX_UPLOAD_FOLDER_BYTES) {
      await sweepOldUploads(dir);
      if ((await uploadFolderBytes(dir)) + buffer.length > MAX_UPLOAD_FOLDER_BYTES) return { error: UPLOAD_FOLDER_FULL_SENTENCE };
    }
    const base = `${Date.now()}-${sanitizeUploadName(name)}`;
    // WHY 'wx' and a counter: two uploads with one name in the same millisecond (two devices at once) must never overwrite each other; the second gets its own file.
    for (let n = 0; n < 50; n++) {
      const filePath = path.join(dir, n === 0 ? base : `${n}-${base}`);
      try {
        // 0600: the attachment is for this user and the assistant only.
        await fs.promises.writeFile(filePath, buffer, { mode: 0o600, flag: 'wx' });
        return { path: filePath };
      } catch (e) { if ((e as { code?: string }).code !== 'EEXIST') throw e; }
    }
    return { error: 'Upload failed' };
  } catch {
    // (the folder or disk refused: the person is told "Upload failed", nothing was written)
    return { error: 'Upload failed' };
  }
}
