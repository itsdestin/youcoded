// Saving a very long paste as a text file the message can attach (fs:save-pasted-text; a phone uploads it through
// file:upload instead). Text only, into the app's own folder under a name the app picks: not a general write.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PASTED_TEXT_PREFIX, isPastedTextPath } from '../shared/pasted-text';
import { MAX_UPLOAD_BYTES } from '../shared/upload-limits';

/** Not the temp folder: a draft holding a paste must still have it after a restart. */
const pastedTextDir = (): string => path.join(os.homedir(), '.youcoded', 'pasted-text');

const KEEP_MS = 30 * 24 * 3600_000;

async function sweep(dir: string, now: number): Promise<void> {
  for (const name of await fs.promises.readdir(dir)) {
    if (!isPastedTextPath(name)) continue;
    const full = path.join(dir, name);
    // benign: already gone
    const st = await fs.promises.lstat(full).catch(() => null);
    if (st?.isFile() && now - st.mtimeMs > KEEP_MS) await fs.promises.unlink(full).catch(() => { /* benign: already gone */ });
  }
}

/** The saved file's path, or null when it could not be saved (the caller then leaves the words in the box). */
export async function savePastedText(text: unknown, dir = pastedTextDir()): Promise<string | null> {
  if (typeof text !== 'string' || !text || Buffer.byteLength(text) > MAX_UPLOAD_BYTES) return null;
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${PASTED_TEXT_PREFIX}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`);
    await fs.promises.writeFile(file, text, { mode: 0o600, flag: 'wx' });
    void sweep(dir, Date.now()).catch(() => { /* benign: old pastes are cleared next time */ });
    return file;
  } catch {
    return null;
  }
}
