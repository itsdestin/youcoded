// Writes a composer recording. Security: main writes it, and only after checking it is a plain 16 kHz mono 16-bit WAV, so this
// channel cannot put arbitrary files on disk. Bytes arrive raw, or as base64 from Android.
import { promises as fs } from 'fs';
import * as path from 'path';
import type { RecordingSaveResult } from '../../shared/media-types';

/** 10 minutes of 16 kHz 16-bit mono (19.2 MB) plus header; the page stops there. */
export const MAX_RECORDING_BYTES = 20 * 1024 * 1024;
const RATE = 16000;

// In <home>/.youcoded/recordings/<chat key>/ (not the project); the key is the media ledger's. Nothing calls
// deleteChatRecordings yet: the app has no way to delete a chat.
export interface SaveRecordingArgs { chatKey: string | undefined; homeDir: string; wav: unknown; now?: () => Date }

export const recordingsRoot = (homeDir: string): string => path.join(path.resolve(homeDir), '.youcoded', 'recordings');
/** The key becomes a folder name: nothing that climbs out or hides. No trailing dot (Windows drops it). */
const SAFE_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/;
const chatDir = (homeDir: string, chatKey: string | undefined): string | null =>
  typeof chatKey === 'string' && SAFE_KEY.test(chatKey) && chatKey !== '..' ? path.join(recordingsRoot(homeDir), chatKey) : null;
/** Chat key of a recorder file, else null: `real` (links resolved) must sit directly in a chat folder of `rootReal`, the REAL root
 *  (~/.youcoded may be a link), with the recorder's name. Gates the file reader and phones. */
export function ownRecordingKey(real: string, rootReal: string): string | null {
  const rel = path.relative(rootReal, real).split(path.sep);
  return rel.length === 2 && SAFE_KEY.test(rel[0]) && NAME.test(rel[1]) ? rel[0] : null;
}
export const isOwnRecordingFile = (real: string, rootReal: string): boolean => ownRecordingKey(real, rootReal) !== null;
/** Null when it does not exist yet. */
export async function recordingsRootReal(homeDir: string): Promise<string | null> { return fs.realpath(recordingsRoot(homeDir)).catch(() => null); } // benign: no recordings folder yet means nothing is there

const pad = (n: number) => String(n).padStart(2, '0');

export async function saveRecording(a: SaveRecordingArgs): Promise<RecordingSaveResult> {
  const dir = chatDir(a.homeDir, a.chatKey);
  if (!dir) return { ok: false, error: 'This chat is not open on this computer.' };
  // Length estimated before decoding, so an oversized request is never copied.
  const raw = a.wav instanceof Uint8Array ? a.wav : null;
  if (!raw && (typeof a.wav !== 'string' || a.wav.length > Math.ceil((MAX_RECORDING_BYTES * 4) / 3) + 8)) return { ok: false, error: 'That recording is too long to attach.' };
  const bytes = raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : Buffer.from(a.wav as string, 'base64');
  if (bytes.length > MAX_RECORDING_BYTES) return { ok: false, error: 'That recording is too long to attach.' };
  const wav = readHeader(bytes);
  if (!wav) return { ok: false, error: 'That is not a recording the app made.' };
  if (wav.dataBytes === 0) return { ok: false, error: 'There was nothing in that recording.' };

  try {
    await fs.mkdir(dir, { recursive: true });
    // A linked folder could send a save outside our folder.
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

async function isPlainFolder(dir: string): Promise<boolean> {
  const st = await fs.lstat(dir);
  return st.isDirectory() && !st.isSymbolicLink();
}

const NAME = /^Recording \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}( \(\d+\))?\.wav$/;
// A Claude Code chat may own two folders (session id before its conversation id was known).
export interface DeleteRecordingArgs { chatKeys: ReadonlyArray<string | undefined>; homeDir: string; filePath: unknown }
/** Removes only a real file with the recorder's name directly inside one of THIS chat's folders. */
export async function deleteRecording(a: DeleteRecordingArgs): Promise<{ ok: boolean }> {
  if (typeof a.filePath !== 'string' || !NAME.test(path.basename(a.filePath))) return { ok: false };
  const key = path.basename(path.dirname(path.resolve(a.filePath)));
  if (!SAFE_KEY.test(key) || !a.chatKeys.includes(key)) return { ok: false };
  try {
    const dir = path.join(recordingsRoot(a.homeDir), key);
    if (!(await isPlainFolder(dir))) return { ok: false };
    const realDir = await fs.realpath(dir);
    if (realDir !== path.join(await fs.realpath(recordingsRoot(a.homeDir)), key)) return { ok: false };
    const file = path.join(realDir, path.basename(a.filePath));
    if (path.resolve(a.filePath) !== file && path.join(dir, path.basename(a.filePath)) !== path.resolve(a.filePath)) return { ok: false };
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false };
    await fs.unlink(file);
    return { ok: true };
  } catch { return { ok: false }; }
}

/** Removes only plain folders directly under the recordings area, never a link. */
export async function deleteChatRecordings(a: { chatKeys: ReadonlyArray<string | undefined>; homeDir: string }): Promise<{ ok: boolean }> {
  let ok = true;
  for (const k of new Set(a.chatKeys.filter((x): x is string => typeof x === 'string'))) {
    const dir = chatDir(a.homeDir, k);
    if (!dir) { ok = false; continue; }
    try {
      if (!(await isPlainFolder(dir))) { ok = false; continue; }
      await fs.rm(dir, { recursive: true, force: true });
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') ok = false; }
  }
  return { ok };
}

/** Data length of the page's 44-byte-header WAV format, else null. */
function readHeader(b: Buffer): { dataBytes: number } | null {
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE' || b.toString('ascii', 12, 16) !== 'fmt ' || b.toString('ascii', 36, 40) !== 'data') return null;
  if (b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== RATE || b.readUInt16LE(34) !== 16) return null;
  const dataBytes = b.readUInt32LE(40);
  return dataBytes === b.length - 44 ? { dataBytes } : null;
}
