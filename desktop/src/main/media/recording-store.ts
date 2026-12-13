// Writes a recording the composer made (card 267 task 10, design §10).
//
// WHY main writes it and not the page: the page only has the sound; main knows the chat's folder and keeps every file write off the page. The bytes arrive
// as base64 (a phone's socket cannot carry raw bytes) and are checked to be a plain 16 kHz mono 16-bit WAV (what the page's recorder makes) before anything
// touches the disk, so this channel cannot be used to put arbitrary files in a project.
import { promises as fs } from 'fs';
import * as path from 'path';
import type { RecordingSaveResult } from '../../shared/media-types';

/** 10 minutes of 16 kHz 16-bit mono is 19.2 MB; the page stops there on its own, so this is the same limit with room for the header. */
export const MAX_RECORDING_BYTES = 20 * 1024 * 1024;
const RATE = 16000;

export interface SaveRecordingArgs { cwd: string | undefined; homeDir: string; wavBase64: unknown; now?: () => Date }

const pad = (n: number) => String(n).padStart(2, '0');

export async function saveRecording(a: SaveRecordingArgs): Promise<RecordingSaveResult> {
  if (!a.cwd) return { ok: false, error: 'This chat is not open on this computer.' };
  // WHY the length is estimated before decoding: base64 is 4 characters per 3 bytes, so an oversized request is refused without making a second copy of it.
  if (typeof a.wavBase64 !== 'string' || a.wavBase64.length > Math.ceil((MAX_RECORDING_BYTES * 4) / 3) + 8) return { ok: false, error: 'That recording is too long to attach.' };
  const bytes = Buffer.from(a.wavBase64, 'base64');
  if (bytes.length > MAX_RECORDING_BYTES) return { ok: false, error: 'That recording is too long to attach.' };
  const wav = readHeader(bytes);
  if (!wav) return { ok: false, error: 'That is not a recording the app made.' };
  if (wav.dataBytes === 0) return { ok: false, error: 'There was nothing in that recording.' };

  const dir = recordingsDir(a.cwd, a.homeDir);
  try {
    await fs.mkdir(dir, { recursive: true });
    // WHY (review 2026-12-13): a Recordings folder that is a link to somewhere else would let a save land outside the project, so it is refused, not followed.
    if (!(await isPlainFolder(dir))) return { ok: false, error: 'The Recordings folder is not an ordinary folder, so the recording was not saved.' };
    const d = (a.now ?? (() => new Date()))();
    const stem = `Recording ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
    for (let n = 1; n < 1000; n++) {
      const name = `${stem}${n === 1 ? '' : ` (${n})`}.wav`;
      const file = path.join(await fs.realpath(dir), name);
      try {
        await fs.writeFile(file, bytes, { flag: 'wx' }); // wx: never overwrite
        return { ok: true, path: file, name, durationSec: wav.dataBytes / 2 / RATE };
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
    return { ok: false, error: 'Could not find a free name for the recording.' };
  } catch (e) {
    return { ok: false, error: `The recording could not be saved: ${(e as NodeJS.ErrnoException).code ?? 'unknown error'}.` };
  }
}

/** Where a chat's recordings live. WHY: a chat with no project (its folder is the home folder) must not fill the home folder (same rule as Generated Media). */
function recordingsDir(cwdIn: string, homeDir: string): string {
  const home = path.resolve(homeDir);
  const cwd = path.resolve(cwdIn);
  return cwd === home ? path.join(home, 'Music', 'YouCoded') : path.join(cwd, 'Recordings');
}
async function isPlainFolder(dir: string): Promise<boolean> {
  const st = await fs.lstat(dir);
  return st.isDirectory() && !st.isSymbolicLink();
}

const NAME = /^Recording \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}( \(\d+\))?\.wav$/;
export interface DeleteRecordingArgs { cwd: string | undefined; homeDir: string; filePath: unknown }
/** Removes a recording the composer made and then took out of the message box. WHY so narrow: it is only ever a file with the recorder's own name, directly in this
 *  chat's recordings folder, and a real file (never a link), so this channel cannot delete anything else. */
export async function deleteRecording(a: DeleteRecordingArgs): Promise<{ ok: boolean }> {
  if (!a.cwd || typeof a.filePath !== 'string' || !NAME.test(path.basename(a.filePath))) return { ok: false };
  try {
    const dir = recordingsDir(a.cwd, a.homeDir);
    if (!(await isPlainFolder(dir))) return { ok: false };
    const file = path.join(await fs.realpath(dir), path.basename(a.filePath));
    if (path.resolve(a.filePath) !== file) return { ok: false };
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false };
    await fs.unlink(file);
    return { ok: true };
  } catch { return { ok: false }; }
}

/** The data length of a 44-byte-header WAV in exactly the format the page writes, or null. */
function readHeader(b: Buffer): { dataBytes: number } | null {
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE' || b.toString('ascii', 12, 16) !== 'fmt ' || b.toString('ascii', 36, 40) !== 'data') return null;
  if (b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== RATE || b.readUInt16LE(34) !== 16) return null;
  const dataBytes = b.readUInt32LE(40);
  return dataBytes === b.length - 44 ? { dataBytes } : null;
}
