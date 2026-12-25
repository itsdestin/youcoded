// What the computer keeps so a phone's open editor can go on after its session ended (asleep too long, taken over, or the
// app restarted): which file, the file as that editor last knew it, and the document's pictures, which the editor names
// but does not hold. One folder per session under <userData>/office-phone/<hash of token>, 0700.
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { log } from '../logger';
import type { OfficeSession } from './office-sessions';

type Stamp = { size: number; mtimeMs: number };
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
/** A close can cross with the same file opening again on the old token. */
const FORGET_AFTER_MS = 60_000;

let root: string | null = null;
const writing = new WeakMap<OfficeSession, Promise<void>>();

/** RemoteServer gives phones negative ids; windows' are positive. */
export const isPhoneSession = (s: OfficeSession): boolean => s.senderId < 0;
const dirOf = (token: string) => path.join(root!, createHash('sha256').update(token).digest('hex').slice(0, 32));

export async function keepPhoneRecordsIn(userData: string, now = Date.now()): Promise<void> {
  root = path.join(userData, 'office-phone');
  for (const name of await fsp.readdir(root).catch(() => [] as string[])) {
    const dir = path.join(root, name);
    const at = await fsp.stat(path.join(dir, 'info.json')).then((st) => st.mtimeMs, () => 0);
    if (now - at > KEPT_MS) await fsp.rm(dir, { recursive: true, force: true }).catch(() => { /* benign: tried again next start */ });
  }
}

/** Safe to call often: only new pictures are copied (their names are never reused). Never rejects. */
export function recordForPhone(s: OfficeSession): Promise<void> {
  if (!root || !isPhoneSession(s)) return Promise.resolve();
  const dir = dirOf(s.token);
  const work = async () => {
    const media = path.join(dir, 'media');
    await fsp.mkdir(media, { recursive: true, mode: 0o700 });
    const have = new Set(await fsp.readdir(media));
    for (const n of await fsp.readdir(path.join(s.temp, 'media')).catch(() => [] as string[])) {
      if (have.has(n)) continue;
      await fsp.copyFile(path.join(s.temp, 'media', n), path.join(media, `${n}.part`));
      await fsp.rename(path.join(media, `${n}.part`), path.join(media, n));
    }
    if (!s.knownStamp) return;
    await fsp.writeFile(path.join(dir, 'info.json.part'), JSON.stringify({ path: s.path, stamp: s.knownStamp }));
    await fsp.rename(path.join(dir, 'info.json.part'), path.join(dir, 'info.json'));
  };
  const p = (writing.get(s) ?? Promise.resolve()).then(work).catch((e) => log('WARN', 'Office', 'keeping a phone\'s place failed', { code: (e as NodeJS.ErrnoException)?.code ?? null }));
  writing.set(s, p);
  return p;
}
export const phoneRecordSettled = (s: OfficeSession): Promise<void> => writing.get(s) ?? Promise.resolve();

/** Puts the ended session's pictures in this one's. Null when nothing is known of it for this file. */
export async function takePhoneRecord(s: OfficeSession, token: string): Promise<Stamp | null> {
  if (!root || !isPhoneSession(s)) return null;
  const dir = dirOf(token);
  const info = await fsp.readFile(path.join(dir, 'info.json'), 'utf8').then((t) => JSON.parse(t) as { path?: unknown; stamp?: Stamp }, () => null);
  if (!info || info.path !== s.path || typeof info.stamp?.size !== 'number' || typeof info.stamp.mtimeMs !== 'number') return null;
  const media = path.join(s.temp, 'media');
  await fsp.rm(media, { recursive: true, force: true });
  await fsp.cp(path.join(dir, 'media'), media, { recursive: true, filter: (f) => !f.endsWith('.part') });
  return info.stamp;
}

export function forgetPhoneRecord(token: string, afterMs = FORGET_AFTER_MS): void {
  if (!root) return;
  const dir = dirOf(token);
  setTimeout(() => { void fsp.rm(dir, { recursive: true, force: true }).catch(() => { /* benign: pruned later */ }); }, afterMs).unref();
}
