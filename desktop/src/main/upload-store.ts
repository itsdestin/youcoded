// upload-store.ts — where a phone's attached files land on the computer, how big one may be, and the sweep that
// clears old ones.
//
// WHY (2026-10-01 one-core R3-SEC): file:upload accepted anything the socket would carry (50 MB) with no cap of its own,
// and the only cleanup was an hourly timer that never ran in an app that restarts more than hourly. The folder is
// the computer's temp folder, never a project, so this is the only place that writes into it and the only one that
// deletes from it.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensurePrivateTempDir } from './private-temp-dir';
import { clampUploadName } from '../shared/upload-name';

/** The temp folder a phone's uploads are written to (and the one folder, outside every project, a phone may preview). */
const UPLOAD_DIR_NAME = 'claude-desktop-uploads';
export const uploadDir = (): string => path.join(os.tmpdir(), UPLOAD_DIR_NAME);

/**
 * The largest file a phone may attach. 25 MB: a phone photo is 2 to 12 MB and a scanned multi-page PDF a few more,
 * so this covers what people attach; it also keeps the base64 form (a third bigger, ~33 MB) inside the socket's
 * 50 MB frame limit with room to spare, and stops one tap from putting a video's worth of data in the computer's
 * temp folder and in memory at once.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** The phone-facing sentence when a file is over the cap. */
export const UPLOAD_TOO_LARGE_SENTENCE = 'That file is over 25 MB, the most a phone can send to the computer. Attach a smaller one.';

/**
 * The most the whole upload folder may hold. WHY (2026-10-01 one-core R3-SEC review): the per-file cap alone let a phone fill
 * the computer's disk 25 MB at a time, with files kept an hour. 200 MB is eight maximum files or dozens of photos.
 */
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

/** An upload is deleted once it is this old. Unchanged from the hourly timer this replaces. */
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
