// Where a phone's attached files and pasted pictures land, how big uploads may be, and the old-file sweep. The
// folders are in ~/.cache, never inside a project — and not the OS temp folder, which a reboot empties while a file
// can still be waiting in someone's unsent message. NOT ~/.youcoded: the guards over the app's own settings cover it,
// so the assistant would ask before using an attached file and the file viewer would refuse to edit one.
import fs from 'fs';
import os from 'os';
import path from 'path';

/** The folder a phone's uploads are written to (and the one folder, outside every project, a phone may preview). */
export const uploadDir = (): string => path.join(os.homedir(), '.cache', 'youcoded', 'uploads');
/** The folder pictures pasted on the computer are written to. */
export const pasteDir = (): string => path.join(os.homedir(), '.cache', 'youcoded', 'pastes');
/** How long a paste or upload is kept: an unsent message can hold one for days. */
export const ATTACHMENT_MAX_AGE_MS = 7 * 24 * 3600_000;

/** Largest phone attachment (shared/upload-limits.ts, which the phone's page also checks). Keeps the base64
 *  form inside the socket's frame limit. */
export { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE } from '../shared/upload-limits';

/** Cap on the whole folder, so per-file uploads cannot fill the disk. */
export const MAX_UPLOAD_FOLDER_BYTES = 200 * 1024 * 1024;
export const UPLOAD_FOLDER_FULL_SENTENCE = 'The computer’s space for attachments is full right now. Try again in a little while, or attach fewer files.';

/** Make room for `incoming` bytes by removing the oldest files over `keepMs` old, and no more than it takes: an
 *  earlier attachment can still be waiting in an unsent message. False when that is not enough. */
export async function makeUploadRoom(incoming: number, dir = uploadDir(), keepMs = 3600_000, now = Date.now()): Promise<boolean> {
  const files: Array<{ full: string; size: number; mtimeMs: number }> = [];
  // benign: a folder that cannot be listed holds nothing to remove; the write that follows reports the real error
  for (const name of await fs.promises.readdir(dir).catch(() => [] as string[])) {
    const full = path.join(dir, name);
    // benign: a file that vanished takes no room
    const st = await fs.promises.lstat(full).catch(() => null);
    if (st?.isFile()) files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
  }
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const file of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total + incoming <= MAX_UPLOAD_FOLDER_BYTES || now - file.mtimeMs <= keepMs) break;
    // benign: a file that cannot be removed still counts, so the upload is refused rather than over the cap
    try { await fs.promises.unlink(file.full); total -= file.size; } catch { /* kept */ }
  }
  return total + incoming <= MAX_UPLOAD_FOLDER_BYTES;
}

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
export async function sweepOldUploads(dir = uploadDir(), maxAgeMs = ATTACHMENT_MAX_AGE_MS, now = Date.now()): Promise<number> {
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

// MESH-STANDIN(P3): the one upload path a phone's file:upload and a paired device's attachment both end in.
export async function storeUpload(_name: unknown, _buffer: Buffer): Promise<{ path: string } | { error: string }> { return { error: 'Upload failed' }; }
