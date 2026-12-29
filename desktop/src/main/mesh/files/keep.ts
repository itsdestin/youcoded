// What a device that is OFF still gets: this device's newest change of a project, stored at the server until that device takes it.
// ONE bundle per project and sending device, addressed to everyone, from the newest point every off device has, plus this device's tip as a
// note ("there is something newer here"), which goes alone when the change cannot be stored. Older ones are removed once the newer one is in.
// The other side needs nothing new: the pieces and the tip are the ones a live transfer sends (inbox, import, merge).
import fs from 'fs';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import type { CborValue } from '../crypto/cbor';
import type { CarrierGit } from './git-run';
import { CHUNK_BYTES, KIND_CHUNK, chunkBody } from './wire';
import { reportFailure } from '../../report-failure';

/** The largest change that is stored; past it (and for a first copy) the files go only while both devices are on. */
export const KEEP_MAX_BYTES = 25 * 1024 * 1024;
/** How long a stored change is counted on: the server lets stored project files go 30 days after the last one. Older, it is stored again. */
export const KEPT_FOR_MS = 29 * 24 * 60 * 60_000;
/** How long after storing before the next change is stored: 2 minutes, plus half a minute for every MB the last one was (a big one is not sent up again at every save). */
export const keepGapMs = (bytes: number): number => 120_000 + (bytes / (1024 * 1024)) * 30_000;
/** A project without a change for this long is stored at once: the wait above holds only while changes keep coming (a lid may be shut next).
 *  15 s for a change of up to 2 MB, up to 60 s near the cap, so that a large one is not uploaded again at every short pause. */
export const keepQuietMs = (bytes: number): number => Math.min(60_000, 15_000 + 45_000 * Math.sqrt(Math.max(0, bytes / (1024 * 1024) - 2) / 23));

/** What is stored now. `base` null: only the note. `first`: the server's number of its first message (older ones are below it). */
export interface Kept { head: string; base: string | null; at: number; bytes: number; first?: number; /** a note of something newer still has been stored since */ noted?: true }
export interface Away { peer: string; /** the newest commit of ours that device is known to have (null: none, so only the note) */ base: string | null }

export interface KeepLink {
  /** Store a frame at the server for devices that are off: resolves with the server's number for it (null: it took no number), rejects when it will not take it. */
  keep?(a: { group: string; kind: string; body: CborValue }): Promise<number | null>;
  /** Remove this device's own stored messages of a group numbered below `before`. */
  dropKept?(group: string, before: number): Promise<void>;
}

export interface KeepPort {
  link: KeepLink; group: string; projectId: string; git: CarrierGit; selfId: string;
  outDir: () => Promise<string>;
  isAnc: (a: string, b: string) => Promise<boolean>;
  has: (id: string) => Promise<boolean>;
  get: () => Kept | undefined;
  /** Saved durably. */
  set: (k: Kept | undefined) => Promise<void>;
  /** Run inside the project's queue. */
  serial: (fn: () => Promise<void>) => Promise<void>;
  tip: (head: string) => Promise<{ kind: string; body: CborValue }>;
  run?: () => Promise<number>;
  now: () => number;
  log: (m: string) => void;
}

const ALL = Number.MAX_SAFE_INTEGER;

export class Keeping {
  /** A store is on its way (it may wait for this device to be connected). */
  busy = false;
  /** A change that off devices lack is not stored yet (it is too soon after the last one). */
  unstored = false;
  /** The newest version looked at, and when it was first seen. */
  private seen?: { head: string; at: number };
  constructor(private readonly p: KeepPort) {}

  /** Only the note is stored (too big, refused, or no version to start from): the files themselves have not left this device. */
  get left(): boolean { return this.p.get()?.base === null; }

  /** One look, inside the project's queue. `holders` = where each device that holds the project says it stands. It never waits for the server. */
  async look(head: string, away: Away[], holders: string[], hurry: boolean): Promise<void> {
    const p = this.p; const { keep, dropKept } = p.link;
    if (!keep || !dropKept) return;
    if (this.seen?.head !== head) this.seen = { head, at: p.now() };
    // (a store on its way carries an older version: this one is looked at again)
    if (this.busy) { this.unstored = away.length > 0; return; }
    const old = p.get();
    const kept = old && p.now() - old.at < KEPT_FOR_MS ? old : undefined;
    if (kept && holders.length && (await this.all(holders, async (at) => (await p.has(at)) && p.isAnc(kept.head, at)))) {
      // every device has it: nothing is left waiting
      try { await dropKept.call(p.link, p.group, ALL); await p.set(undefined); }
      catch (e) { p.log(`the stored change could not be removed yet: ${(e as Error).message.slice(0, 80)}`); }
      return;
    }
    this.unstored = false;
    if (!away.length) return;
    if (kept?.head === head && (kept.base === null || (await this.all(away, async (a) => a.base !== null && p.isAnc(kept.base!, a.base))))) return;
    if (kept && !hurry && p.now() - this.seen.at < keepQuietMs(kept.bytes) && p.now() - kept.at < keepGapMs(kept.bytes)) {
      this.unstored = true;
      // WHY the note does not wait: a device waking now must hear that something newer exists. One is enough until the next store (which removes it).
      if (!kept.noted && kept.head !== head) {
        await p.set({ ...kept, noted: true });
        void keep.call(p.link, { group: p.group, ...(await p.tip(head)) }).catch((e: Error) => p.log(`the note of a newer change was not stored: ${e.message.slice(0, 80)}`));
      }
      return;
    }
    const cut = await this.cut(head, away);
    const note = await p.tip(head);
    this.busy = true;
    // WHY handed over here and waited for outside the queue: a send resolves only when the server has the frame, which can be a long time
    // WHY the note first: the reader learns this device has that version before it takes the pieces in, so it does not store our own change back for us
    const sends = [keep.call(p.link, { group: p.group, ...note }), ...cut.pieces.map((body) => keep.call(p.link, { group: p.group, kind: KIND_CHUNK, body }))];
    void this.settle(head, cut, note, sends).catch((cause) => reportFailure({ what: 'store a project change for a device that is off', cause, where: 'mesh.files', scope: p.projectId })).finally(() => { this.busy = false; });
  }

  private async settle(head: string, cut: { base: string | null; bytes: number }, note: { kind: string; body: CborValue }, sends: Array<Promise<number | null>>): Promise<void> {
    const p = this.p;
    const done = await Promise.allSettled(sends);
    const refused = done.find((r) => r.status === 'rejected');
    let { base, bytes } = cut; let first = done[0].status === 'fulfilled' ? done[0].value : null;
    if (refused) {
      // no room (or holding went off under us): what is there is stale or half; the note alone says that something newer exists
      p.log(`a change was not stored for the devices that are off: ${String((refused as PromiseRejectedResult).reason?.message ?? '').slice(0, 80)}`);
      await p.link.dropKept!(p.group, ALL);
      base = null; bytes = 0;
      first = await p.link.keep!({ group: p.group, ...note }).catch(() => null);   // benign: the refusal is logged above; the next change stores again
    } else if (first !== null) await p.link.dropKept!(p.group, first);
    await p.serial(() => p.set({ head, base, at: p.now(), bytes, ...(first !== null ? { first } : {}) }));
  }

  /** The pieces of a bundle from the newest point every off device has, or none (a first copy, or too big). */
  private async cut(head: string, away: Away[]): Promise<{ base: string | null; bytes: number; pieces: CborValue[] }> {
    const p = this.p; const none = { base: null, bytes: 0, pieces: [] };
    const bases = [...new Set(away.map((a) => a.base).filter((b): b is string => b !== null))];
    if (!bases.length) return none;
    const base = bases.length === 1 ? bases[0] : (await p.git.run(['merge-base', '--octopus', ...bases], { ok: true })).out.trim();
    if (!base) return none;
    // (a guess from the sizes on disk first, so a far too big bundle is never written)
    if (Number((await p.git.run(['rev-list', '--objects', '--disk-usage', head, `^${base}`])).out.trim()) > KEEP_MAX_BYTES * 1.5) return none;
    const file = path.join(await p.outDir(), `kept-${randomBytes(8).toString('hex')}.bundle`);
    try {
      await p.git.run(['update-ref', `refs/tips/${p.selfId}`, head]);
      await p.git.run(['bundle', 'create', '--quiet', file, `refs/tips/${p.selfId}`, `^${base}`]);
      if ((await fs.promises.stat(file)).size > KEEP_MAX_BYTES) return none;
      const all = await fs.promises.readFile(file);
      const id = randomBytes(16); const sha = createHash('sha256').update(all).digest();
      const pieces: CborValue[] = []; const run = await p.run?.();
      for (let at = 0; at < all.length; at += CHUNK_BYTES) pieces.push({ ...(chunkBody({ project: p.projectId, bundle: id, at, total: all.length, sha, newTip: head, baseTip: base, bytes: all.subarray(at, at + CHUNK_BYTES) }) as Record<string, CborValue>), ...(run ? { run } : {}) });
      return { base, bytes: all.length, pieces };
    } finally { await fs.promises.rm(file, { force: true }); }
  }

  private async all<T>(list: T[], test: (t: T) => Promise<boolean>): Promise<boolean> {
    for (const t of list) if (!(await test(t))) return false;
    return true;
  }
}
