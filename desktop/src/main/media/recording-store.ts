// Writes a recording the composer made (card 267 task 10, design §10).
//
// WHY main writes it and not the page: the page only has the sound; main knows the chat's folder and keeps every file write off the page. The bytes arrive
// as they are from a computer window, as base64 from the Android app's page (its socket sends text), and are checked to be a plain 16 kHz mono 16-bit WAV (what the page's recorder makes) before anything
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
export interface SaveRecordingArgs { chatKey: string | undefined; homeDir: string; wav?: unknown; wavBase64?: unknown; now?: () => Date }

export const recordingsRoot = (homeDir: string): string => path.join(path.resolve(homeDir), '.youcoded', 'recordings');
/** WHY a strict name: the key becomes a folder name, so nothing that could climb out (`..`, a separator) or hide (`.`) is ever used. */
// No trailing dot: Windows drops it, so `abc.` and `abc` would be one folder.
const SAFE_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/;
const chatDir = (homeDir: string, chatKey: string | undefined): string | null =>
  typeof chatKey === 'string' && SAFE_KEY.test(chatKey) && chatKey !== '..' ? path.join(recordingsRoot(homeDir), chatKey) : null;
/** The chat key of one of the recorder's own files, or null: `real` (already resolved through links) must sit directly inside a chat folder of `rootReal`, the REAL path of the
 *  recordings area (WHY real: ~/.youcoded may itself be a link, e.g. a home on another disk), and carry the recorder's own name. Used by the file reader and the phone gate. */
export function ownRecordingKey(real: string, rootReal: string): string | null {
  const rel = path.relative(rootReal, real).split(path.sep);
  return rel.length === 2 && SAFE_KEY.test(rel[0]) && NAME.test(rel[1]) ? rel[0] : null;
}
export const isOwnRecordingFile = (real: string, rootReal: string): boolean => ownRecordingKey(real, rootReal) !== null;
/** The real path of the recordings area, or null when it does not exist yet. */
export async function recordingsRootReal(homeDir: string): Promise<string | null> { return fs.realpath(recordingsRoot(homeDir)).catch(() => null); } // benign: no recordings folder yet means nothing is there

const pad = (n: number) => String(n).padStart(2, '0');

export async function saveRecording(a: SaveRecordingArgs): Promise<RecordingSaveResult> {
  const dir = chatDir(a.homeDir, a.chatKey);
  if (!dir) return { ok: false, error: 'This chat is not open on this computer.' };
  // WHY the length is estimated before decoding: base64 is 4 characters per 3 bytes, so an oversized request is refused without making a second copy of it.
  const raw = a.wav instanceof Uint8Array ? a.wav : null;
  if (!raw && (typeof a.wavBase64 !== 'string' || a.wavBase64.length > Math.ceil((MAX_RECORDING_BYTES * 4) / 3) + 8)) return { ok: false, error: 'That recording is too long to attach.' };
  const bytes = raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : Buffer.from(a.wavBase64 as string, 'base64');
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
// WHY a list of keys: a Claude Code chat recorded before its conversation id is known is filed under its session id, later ones under the conversation id; the same chat can
// therefore own more than one folder.
export interface DeleteRecordingArgs { chatKeys: ReadonlyArray<string | undefined>; homeDir: string; filePath: unknown }
/** Removes a recording the composer made and then took out of the message box. WHY so narrow: it is only ever a file with the recorder's own name, directly inside a folder named
 *  for one of THIS chat's keys (taken from the file's own folder, not from the chat's current key), and a real file (never a link), so this channel cannot delete anything else. */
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

/** "Deleted with the chat": removes every recordings folder that chat used (pass its chat key and its session id). WHY it checks like the rest: only a plain folder directly under the
 *  app's recordings area is removed, never a link and never a name that could point elsewhere. A chat that never recorded has no folder, which is fine. */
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

/** The data length of a 44-byte-header WAV in exactly the format the page writes, or null. */
function readHeader(b: Buffer): { dataBytes: number } | null {
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE' || b.toString('ascii', 12, 16) !== 'fmt ' || b.toString('ascii', 36, 40) !== 'data') return null;
  if (b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== RATE || b.readUInt16LE(34) !== 16) return null;
  const dataBytes = b.readUInt32LE(40);
  return dataBytes === b.length - 44 ? { dataBytes } : null;
}
