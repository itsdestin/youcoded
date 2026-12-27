// Ask one device for one bundle and bring it here, over the project copy's own transfer (files/fetch.ts): pieces, a whole-file check, and a cut that continues where it stopped.
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { FetchClient } from '../files/fetch';
import type { SideWant } from '../files/fetch-wire';
import { freeBytesNear } from '../files/fetch-place';
import { writeFileDurable } from '../fs-durable';

/** Left free on the disk after a bundle and the files unpacked from it: the person's own work comes first. */
export const DISK_MARGIN = 512 * 1024 * 1024;
export type BundleFailure = 'offline' | 'no-answer' | 'cancelled' | 'cut' | 'verify-failed' | 'disk' | 'no-room' | 'busy' | 'no-such-chat' | 'error';

export interface BundleAsk {
  client: FetchClient; /** this device's own folder for downloads */ dir: string; from: string; chat: string; want?: SideWant[];
  signal?: AbortSignal; onProgress?: (done: number, total: number) => void; freeBytes?: (near: string) => Promise<number>;
  /** what must stay free; default DISK_MARGIN */ floor?: number;
}
/** The caller deletes `file` when it has unpacked it. */
export async function fetchBundle(a: BundleAsk): Promise<{ ok: true; file: string } | { ok: false; reason: BundleFailure }> {
  await fsp.mkdir(a.dir, { recursive: true, mode: 0o700 });
  // WHY named by what is asked: asking the same thing again finds the pieces already here
  const name = createHash('sha256').update(JSON.stringify([a.from, a.chat, a.want ?? null])).digest('hex').slice(0, 32);
  const file = path.join(a.dir, `${name}.part`); const state = path.join(a.dir, `${name}.json`);
  const head = await a.client.side(a.from, a.chat, a.want, a.signal);
  if (!head.ok) return { ok: false, reason: head.reason as BundleFailure };
  const sha = head.head.sha!.toString('hex'); const total = head.head.total!;
  const free = await (a.freeBytes ?? freeBytesNear)(a.dir).catch(() => Number.POSITIVE_INFINITY /* benign: free space cannot be read: a full disk still shows as a write error */);
  // twice the bundle: it sits here while its files are written
  if (free < total * 2 + (a.floor ?? DISK_MARGIN)) { a.client.release(a.from, head.id); return { ok: false, reason: 'no-room' }; }
  type State = { sha: string; chunk: number; have: number[] };
  let kept: State | null = await fsp.readFile(state, 'utf8').then((s) => JSON.parse(s) as State, () => null /* benign: nothing kept */).catch(() => null /* benign: unreadable: started again */);
  if (kept && (kept.sha !== sha || !(await fsp.stat(file).then(() => true, () => false /* benign: gone */)))) kept = null;
  if (!kept) { await fsp.rm(file, { force: true }); await fsp.writeFile(file, '', { mode: 0o600, flag: 'wx' }); }
  const chunk = kept?.chunk ?? a.client.chunkBytes;
  const save = async (have: ReadonlySet<number>, size: number): Promise<void> => writeFileDurable(state, Buffer.from(JSON.stringify({ sha, chunk: size, have: [...have] })));
  const r = await a.client.download(a.from, head.id, head.head, file, a.onProgress ?? (() => undefined), a.signal, { have: new Set(kept?.have ?? []), chunk, save });
  if (r.ok) { await fsp.rm(state, { force: true }); return { ok: true, file }; }
  if (r.reason !== 'cut' && r.reason !== 'cancelled') await fsp.rm(state, { force: true });
  return { ok: false, reason: r.reason };
}
