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
import { ensureDir, writeFileDurable } from '../fs-durable';
import type { ChunkBody } from './wire';

export class InboxRefusal extends Error {
  constructor(readonly code: 'quota' | 'inconsistent' | 'checksum' | 'size', msg: string) { super(msg); this.name = 'InboxRefusal'; }
}

interface Meta { total: number; of: number; sha: string; newTip: string; baseTip: string | null; project: string; started: number }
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
    await ensureDir(this.dir);
    const k = this.key(sender, c.bundle);
    const metaFile = path.join(this.dir, `${k}.meta.json`);
    let meta: Meta | null = null;
    try { meta = JSON.parse(await fs.promises.readFile(metaFile, 'utf8')) as Meta; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const declared: Meta = { total: c.total, of: c.of, sha: c.sha.toString('hex'), newTip: c.newTip, baseTip: c.baseTip, project: c.project, started: this.now() };
    if (meta) {
      // every chunk of one transfer must say the same thing about the whole
      if (meta.total !== declared.total || meta.of !== declared.of || meta.sha !== declared.sha || meta.newTip !== declared.newTip) {
        throw new InboxRefusal('inconsistent', 'a chunk disagrees with the transfer it belongs to');
      }
    } else {
      // WHY the quota is checked for the whole declared size up front: a transfer that cannot fit is refused at its first chunk, not after filling the disk
      if ((await this.usedBytes()) + c.total > this.o.quotaBytes) throw new InboxRefusal('quota', 'the inbox is full of other transfers');
      await writeFileDurable(metaFile, Buffer.from(JSON.stringify(declared)));
    }
    this.o.crash?.('inbox:before-part');
    await writeFileDurable(path.join(this.dir, `${k}.${c.index}.part`), c.bytes);
    this.o.crash?.('inbox:after-part');
    // complete?
    for (let i = 0; i < c.of; i++) { try { await fs.promises.access(path.join(this.dir, `${k}.${i}.part`)); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } }
    return this.assemble(sender, k, c);
  }

  private async assemble(sender: string, k: string, c: ChunkBody): Promise<Assembled> {
    const out = path.join(this.dir, `${k}.bundle`);
    // WHY the pid: two processes sharing a folder must not write one temp path (repo invariant atomic-tmp-name-per-process)
    const tmp = `${out}.${process.pid}.tmp`;
    const h = createHash('sha256');
    let size = 0;
    const fh = await fs.promises.open(tmp, 'w', 0o600);
    try {
      for (let i = 0; i < c.of; i++) {
        const b = await fs.promises.readFile(path.join(this.dir, `${k}.${i}.part`));
        h.update(b); size += b.length;
        await fh.write(b);
      }
      await fh.sync();
    } finally { await fh.close(); }
    const bad = size !== c.total ? new InboxRefusal('size', 'the bundle is not the size it declared') : !h.digest().equals(c.sha) ? new InboxRefusal('checksum', 'the bundle does not match its checksum') : null;
    if (bad) { await this.drop(k); await fs.promises.rm(tmp, { force: true }); throw bad; }
    await fs.promises.rename(tmp, out);
    this.o.crash?.('inbox:after-assemble');
    // parts are not needed any more; the bundle file is what the importer reads
    for (let i = 0; i < c.of; i++) await fs.promises.rm(path.join(this.dir, `${k}.${i}.part`), { force: true });
    await fs.promises.rm(path.join(this.dir, `${k}.meta.json`), { force: true });
    return { sender, bundleId: k.slice(sender.length + 1), file: out, newTip: c.newTip, baseTip: c.baseTip };
  }

  /** Which pieces of one transfer are on disk, as a bit per piece (the sender's pace and resume: it sends only what this says is missing). Reads the folder once. */
  async have(sender: string, bundle: Buffer, of: number): Promise<Buffer> {
    const bits = Buffer.alloc(Math.ceil(of / 8));
    const prefix = `${this.key(sender, bundle)}.`;
    let names: string[] = [];
    try { names = await fs.promises.readdir(this.dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    for (const n of names) {
      if (!n.startsWith(prefix) || !n.endsWith('.part')) continue;
      const i = Number(n.slice(prefix.length, -'.part'.length));
      if (Number.isInteger(i) && i >= 0 && i < of) bits[i >> 3] |= 1 << (i & 7);
    }
    return bits;
  }

  /** Remove one transfer's parts and notes. */
  async drop(k: string): Promise<void> {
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
    return removed;
  }
}
