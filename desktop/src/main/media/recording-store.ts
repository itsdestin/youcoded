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

// WHERE (owner, 2026-12-19: "App's own folder: hidden from your project; deleted with the chat"): <home>/.youcoded/recordings/<chat key>/. It sits beside the app's other
// per-machine chat data (~/.youcoded/sessions, media-spend.json). The Android app runs this same backend, so there it is the phone's own app data. The chat key is the
// media ledger's (a native chat's session id; a Claude Code chat's first Claude conversation id), so it survives a restart and is what a chat delete removes.
export interface SaveRecordingArgs { chatKey: string | undefined; homeDir: string; wavBase64: unknown; now?: () => Date }

export const recordingsRoot = (homeDir: string): string => path.join(path.resolve(homeDir), '.youcoded', 'recordings');
/** WHY a strict name: the key becomes a folder name, so nothing that could climb out (`..`, a separator) or hide (`.`) is ever used. */
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const chatDir = (homeDir: string, chatKey: string | undefined): string | null =>
  typeof chatKey === 'string' && SAFE_KEY.test(chatKey) && chatKey !== '..' ? path.join(recordingsRoot(homeDir), chatKey) : null;
/** True when `real` (already resolved through links) is one of the recorder's own files directly inside a chat folder of the app's recordings area. Used by the file reader. */
export function isOwnRecordingFile(real: string, homeRealDir: string): boolean {
  const rel = path.relative(recordingsRoot(homeRealDir), real).split(path.sep);
  return rel.length === 2 && SAFE_KEY.test(rel[0]) && NAME.test(rel[1]);
}

const pad = (n: number) => String(n).padStart(2, '0');

export async function saveRecording(a: SaveRecordingArgs): Promise<RecordingSaveResult> {
  const dir = chatDir(a.homeDir, a.chatKey);
  if (!dir) return { ok: false, error: 'This chat is not open on this computer.' };
  // WHY the length is estimated before decoding: base64 is 4 characters per 3 bytes, so an oversized request is refused without making a second copy of it.
  if (typeof a.wavBase64 !== 'string' || a.wavBase64.length > Math.ceil((MAX_RECORDING_BYTES * 4) / 3) + 8) return { ok: false, error: 'That recording is too long to attach.' };
  const bytes = Buffer.from(a.wavBase64, 'base64');
  if (bytes.length > MAX_RECORDING_BYTES) return { ok: false, error: 'That recording is too long to attach.' };
  const wav = readHeader(bytes);
  if (!wav) return { ok: false, error: 'That is not a recording the app made.' };
  if (wav.dataBytes === 0) return { ok: false, error: 'There was nothing in that recording.' };

  try {
    await fs.mkdir(dir, { recursive: true });
    // WHY (review 2026-12-13): a folder that is a link to somewhere else would let a save land outside the app's own folder, so it is refused, not followed.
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
export interface DeleteRecordingArgs { chatKey: string | undefined; homeDir: string; filePath: unknown }
/** Removes a recording the composer made and then took out of the message box. WHY so narrow: it is only ever a file with the recorder's own name, directly in this
 *  chat's recordings folder, and a real file (never a link), so this channel cannot delete anything else. */
export async function deleteRecording(a: DeleteRecordingArgs): Promise<{ ok: boolean }> {
  const dir = chatDir(a.homeDir, a.chatKey);
  if (!dir || typeof a.filePath !== 'string' || !NAME.test(path.basename(a.filePath))) return { ok: false };
  try {
    if (!(await isPlainFolder(dir))) return { ok: false };
    const file = path.join(await fs.realpath(dir), path.basename(a.filePath));
    if (path.resolve(a.filePath) !== file) return { ok: false };
    const st = await fs.lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false };
    await fs.unlink(file);
    return { ok: true };
  } catch { return { ok: false }; }
}

/** "Deleted with the chat": removes that chat's whole recordings folder. WHY it checks like the rest: only a plain folder directly under the app's recordings area
 *  is removed, never a link and never a name that could point elsewhere. A chat that never recorded has no folder, which is fine. */
export async function deleteChatRecordings(a: { chatKey: string | undefined; homeDir: string }): Promise<{ ok: boolean }> {
  const dir = chatDir(a.homeDir, a.chatKey);
  if (!dir) return { ok: false };
  try {
    if (!(await isPlainFolder(dir))) return { ok: false };
    await fs.rm(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (e) { return { ok: (e as NodeJS.ErrnoException).code === 'ENOENT' }; }
}

/** The data length of a 44-byte-header WAV in exactly the format the page writes, or null. */
function readHeader(b: Buffer): { dataBytes: number } | null {
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE' || b.toString('ascii', 12, 16) !== 'fmt ' || b.toString('ascii', 36, 40) !== 'data') return null;
  if (b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== RATE || b.readUInt16LE(34) !== 16) return null;
  const dataBytes = b.readUInt32LE(40);
  return dataBytes === b.length - 44 ? { dataBytes } : null;
}
