// Mesh project files: assembling a bundle from its chunks (design 5.7 "Bundles are bounded", data-loss "crash mid-transfer").
//
// RULES (each has a test in tests/mesh/files/inbox.test.ts):
//  - Every chunk is its own file, written durably, BEFORE it is counted. A crash loses at most the chunk being written, and a repeated
//    chunk simply rewrites the same file: nothing half-applied can exist, because nothing is applied until the bundle is whole and checked.
//  - The whole bundle is assembled into a private temp file and renamed into place only when every part is here AND its SHA-256 and
//    size match what the first chunk declared. A bundle that does not match is deleted and reported, never imported.
//  - Exclusive temp files in a private folder (mode 0700) with a quota: the folder never holds more than `quotaBytes`; a chunk that would
//    exceed it is refused (named, not silent). Partial transfers older than `staleMs` are removed.
//  - A transfer is keyed by (sender, bundle id) where sender is the VERIFIED device of the frame, never anything inside the body, so one
//    device cannot add parts to another's transfer.
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { ensureDirOne, writeFileDurable } from '../fs-durable';
import { BUNDLE_UNIT, unitsOf, type ChunkBody } from './wire';

export class InboxRefusal extends Error {
  constructor(readonly code: 'quota' | 'inconsistent' | 'checksum' | 'size', msg: string) { super(msg); this.name = 'InboxRefusal'; }
}

interface Meta { total: number; sha: string; newTip: string; baseTip: string | null; project: string; started: number }
export interface Assembled { sender: string; bundleId: string; file: string; newTip: string; baseTip: string | null }

export class Inbox {
  constructor(private readonly dir: string, private readonly o: { quotaBytes: number; staleMs?: number; now?: () => number; crash?: (point: string) => void }) {}

  private key(sender: string, id: Buffer): string { return `${sender}-${id.toString('hex')}`; }
  private now(): number { return (this.o.now ?? Date.now)(); }

  private async usedBytes(): Promise<number> {
    let n = 0;
    for (const f of await fs.promises.readdir(this.dir).catch((e) => { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]; throw e; })) {
      try { n += (await fs.promises.stat(path.join(this.dir, f))).size; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    return n;
  }

  /** Take one verified chunk. Returns the finished bundle when this chunk completed one and it checked out; otherwise null (more to come). */
  async accept(sender: string, c: ChunkBody): Promise<Assembled | null> {
    await ensureDirOne(this.dir);   // WHY not recursive (review S6): a vanished project folder must not be rebuilt as a stub by an incoming piece
    const k = this.key(sender, c.bundle);
    const metaFile = path.join(this.dir, `${k}.meta.json`);
    let meta: Meta | null = null;
    try { meta = JSON.parse(await fs.promises.readFile(metaFile, 'utf8')) as Meta; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const declared: Meta = { total: c.total, sha: c.sha.toString('hex'), newTip: c.newTip, baseTip: c.baseTip, project: c.project, started: this.now() };
    if (meta) {
      // every chunk of one transfer must say the same thing about the whole
      if (meta.total !== declared.total || meta.sha !== declared.sha || meta.newTip !== declared.newTip) {
        throw new InboxRefusal('inconsistent', 'a chunk disagrees with the transfer it belongs to');
      }
    } else {
      // WHY a late piece of a bundle that is already whole is ignored (review note): it would start a new transfer record, and its first-piece rule would throw away the sender's NEWER unfinished transfer
      if (this.#finished.includes(k) || (await fs.promises.stat(path.join(this.dir, `${k}.bundle`)).then(() => true, () => false /* benign: no assembled file */))) return null;
      // WHY the sender's other unfinished transfers go first (review of the third live run, M1): a sender has one bundle in flight per project, and a newer snapshot REPLACES the old one. The old half-received parts
      // used to stay for an hour, and a few replacements of a growing file filled the inbox quota, after which every first piece was refused and sync stopped silently.
      await this.dropOthers(sender, k);
      // WHY the quota is checked for the whole declared size up front: a transfer that cannot fit is refused at its first chunk, not after filling the disk
      if ((await this.usedBytes()) + c.total > this.o.quotaBytes) throw new InboxRefusal('quota', 'the inbox is full of other transfers');
      await writeFileDurable(metaFile, Buffer.from(JSON.stringify(declared)), 0o600, true);
    }
    this.o.crash?.('inbox:before-part');
    const unit = c.at / BUNDLE_UNIT;
    const part = path.join(this.dir, `${k}.${unit}.part`);
    // WHY a shorter repeat is left out: a piece is asked again in smaller sizes when the link slows, and must not cut back what is here
    const size = await fs.promises.stat(part).then((st) => st.size, () => 0 /* benign: not here yet */);
    if (c.bytes.length > size) await this.writePart(part, c.bytes);
    this.o.crash?.('inbox:after-part');
    await this.warm(sender, k, c);
    for (let u = unit; u < unit + unitsOf(c.bytes.length); u++) this.known(k).add(u);
    return this.finish(sender, k, c);
  }
  /** Units known to be on disk, per transfer (memory only; read from the folder the first time a transfer is seen, so a restart resumes). Completion is checked against this, not by touching every part again per piece. */
  readonly #got = new Map<string, Set<number>>();
  readonly #warm = new Set<string>();
  private known(k: string): Set<number> { let s = this.#got.get(k); if (!s) { s = new Set(); this.#got.set(k, s); } return s; }
  #written = 0;
  /** The last few transfers that were assembled (a late piece of one of them must not start anything). */
  readonly #finished: string[] = [];
  /** One piece to disk: a temp file renamed into place. WHY the flush to disk only on every 16th piece and at the end: a flush per piece made a 256 MB transfer (~1100 pieces) wait for the disk 1100 times; a piece that a crash tore is caught by the whole-bundle checksum, which refuses the bundle and starts it over. */
  private async writePart(target: string, bytes: Uint8Array): Promise<void> {
    const tmpFile = `${target}.tmp.${process.pid}.${this.#written}`;
    const h = await fs.promises.open(tmpFile, 'wx', 0o600);
    try { await h.writeFile(bytes); if (++this.#written % 16 === 0) await h.sync(); } catch (e) { await h.close(); await fs.promises.rm(tmpFile, { force: true }); throw e; }
    await h.close(); await fs.promises.rename(tmpFile, target);
  }
  /** Is the transfer whole? */
  private async finish(sender: string, k: string, c: ChunkBody): Promise<Assembled | null> {
    if (this.known(k).size < unitsOf(c.total)) return null;
    return this.assemble(sender, k, c);
  }
  /** WHY the folder is read once per transfer per run: after a restart the memory knows nothing, the folder is the truth. */
  private async warm(sender: string, k: string, c: { total: number }): Promise<void> {
    if (this.#warm.has(k)) return;
    this.#warm.add(k);
    for (const p of await this.partsOf(k)) for (let u = p.unit; u < p.unit + unitsOf(p.size) && u < unitsOf(c.total); u++) this.known(k).add(u);
  }
  /** The pieces of one transfer on disk, in order. */
  private async partsOf(k: string): Promise<Array<{ unit: number; size: number; file: string }>> {
    let names: string[] = [];
    try { names = await fs.promises.readdir(this.dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const out: Array<{ unit: number; size: number; file: string }> = [];
    for (const n of names) {
      if (!n.startsWith(`${k}.`) || !n.endsWith('.part')) continue;
      const unit = Number(n.slice(k.length + 1, -'.part'.length)); const file = path.join(this.dir, n);
      if (Number.isInteger(unit) && unit >= 0) out.push({ unit, file, size: (await fs.promises.stat(file)).size });
    }
    return out.sort((a, b) => a.unit - b.unit);
  }
  /** Remove the unfinished transfers of `sender` other than `keep` (a newer bundle replaces them). */
  private async dropOthers(sender: string, keep: string): Promise<void> {
    let names: string[] = [];
    try { names = await fs.promises.readdir(this.dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    for (const n of names.filter((x) => x.startsWith(`${sender}-`) && x.endsWith('.meta.json'))) {
      const other = n.slice(0, -'.meta.json'.length);
      if (other !== keep) { await this.drop(other); this.#got.delete(other); this.#warm.delete(other); }
    }
  }

  private async assemble(sender: string, k: string, c: ChunkBody): Promise<Assembled> {
    const out = path.join(this.dir, `${k}.bundle`);
    // WHY the pid: two processes sharing a folder must not write one temp path (repo invariant atomic-tmp-name-per-process)
    const tmp = `${out}.${process.pid}.tmp`;
    const h = createHash('sha256');
    let size = 0;
    const fh = await fs.promises.open(tmp, 'w', 0o600);
    try {
      // pieces of different sizes may overlap: each contributes what lies past what is already written
      for (const p of await this.partsOf(k)) {
        const skip = size - p.unit * BUNDLE_UNIT;
        if (skip < 0 || skip >= p.size) continue;   // (a hole leaves the size short, refused below)
        const b = (await fs.promises.readFile(p.file)).subarray(skip);
        h.update(b); size += b.length;
        await fh.write(b);
      }
      await fh.sync();
    } finally { await fh.close(); }
    const bad = size !== c.total ? new InboxRefusal('size', 'the bundle is not the size it declared') : !h.digest().equals(c.sha) ? new InboxRefusal('checksum', 'the bundle does not match its checksum') : null;
    if (bad) { this.#got.delete(k); this.#warm.delete(k); await this.drop(k); await fs.promises.rm(tmp, { force: true }); throw bad; }
    await fs.promises.rename(tmp, out);
    this.o.crash?.('inbox:after-assemble');
    // parts are not needed any more; the bundle file is what the importer reads
    for (const p of await this.partsOf(k)) await fs.promises.rm(p.file, { force: true });
    await fs.promises.rm(path.join(this.dir, `${k}.meta.json`), { force: true });
    this.#got.delete(k); this.#warm.delete(k); this.#finished.push(k); if (this.#finished.length > 16) this.#finished.shift();
    return { sender, bundleId: k.slice(sender.length + 1), file: out, newTip: c.newTip, baseTip: c.baseTip };
  }

  /** Which units of one transfer are on disk, as a bit each (the sender's pace and resume: it sends only what this says is missing). */
  async have(sender: string, bundle: Buffer, total: number): Promise<Buffer> {
    const k = this.key(sender, bundle); const of = unitsOf(total);
    await this.warm(sender, k, { total });
    const bits = Buffer.alloc(Math.ceil(of / 8));
    for (const u of this.known(k)) if (u < of) bits[u >> 3] |= 1 << (u & 7);
    return bits;
  }

  /** Remove one transfer's parts and notes. */
  async drop(k: string): Promise<void> {
    this.#got.delete(k); this.#warm.delete(k);   // WHY: the memory of which pieces are on disk must go with them (review note)
    for (const f of await fs.promises.readdir(this.dir)) if (f.startsWith(`${k}.`)) await fs.promises.rm(path.join(this.dir, f), { force: true });
  }

  /** Bundles that were assembled but not yet imported (a crash between "whole" and "imported"): the importer takes them again. */
  async leftovers(): Promise<Array<{ sender: string; file: string }>> {
    let names: string[] = [];
    try { names = await fs.promises.readdir(this.dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    return names.filter((n) => n.endsWith('.bundle')).map((n) => ({ sender: n.split('-')[0], file: path.join(this.dir, n) }));
  }

  /** Remove half-received transfers older than staleMs, and stray temp files. Returns how many transfers were removed. */
  async sweep(): Promise<number> {
    const stale = this.o.staleMs ?? 60 * 60 * 1000;
    let names: string[] = [];
    try { names = await fs.promises.readdir(this.dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    let removed = 0;
    for (const n of names.filter((x) => x.endsWith('.meta.json'))) {
      const f = path.join(this.dir, n);
      try {
        const meta = JSON.parse(await fs.promises.readFile(f, 'utf8')) as Meta;
        if (this.now() - meta.started > stale) { await this.drop(n.slice(0, -'.meta.json'.length)); removed++; }
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    for (const n of names.filter((x) => x.endsWith('.tmp'))) await fs.promises.rm(path.join(this.dir, n), { force: true });
    // WHY (review note): a piece's temp file (`<k>.<i>.part.tmp.<pid>.<n>`) left by a crash is never read again; those older than a minute (not one being written right now) go
    for (const n of names.filter((x) => /\.part\.tmp\.\d+\.\d+$/.test(x))) {
      const f = path.join(this.dir, n);
      const age = await fs.promises.stat(f).then((st) => Date.now() - st.mtimeMs, () => -1 /* benign: already gone */);
      if (age > 60_000) await fs.promises.rm(f, { force: true });
    }
    return removed;
  }
}
