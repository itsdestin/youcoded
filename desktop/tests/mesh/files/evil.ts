// A hostile paired device, for the inbound-check tests: builds a history on top of a victim's (or on its own), with whatever entries it likes
// (including ones real git refuses to make), and ships it as the carrier's own bundle chunks.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { decode, encode } from '../../../src/main/mesh/crypto/cbor';
import { CHUNK_BYTES, KIND_CHUNK, KIND_TIP, chunkBody, tipBody } from '../../../src/main/mesh/files/wire';
import { tmp } from '../helpers';
import type { Dev } from './world';

export interface EvilEntry { path: string; content?: string; mode?: string; oid?: string }
const ENV = { PATH: process.env.PATH!, HOME: process.env.HOME!, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Mallory', GIT_AUTHOR_EMAIL: 'm@x', GIT_COMMITTER_NAME: 'Mallory', GIT_COMMITTER_EMAIL: 'm@x' };

export class Evil {
  readonly dir = tmp('evil-');
  readonly git: string;
  constructor(readonly hex: string) {
    this.git = path.join(this.dir, 'r.git');
    this.g(['init', '-q', '--bare', '-b', 'main', this.git]);
  }
  g(args: string[], input?: string | Buffer): string {
    return execFileSync('git', args, { env: { ...ENV, GIT_DIR: this.git }, input, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
  }
  /** Start from a victim's history (so the tip is connected to theirs). */
  basedOn(victim: Dev): this { this.g(['fetch', '-q', path.join(victim.root, '.youcoded', 'sync.git'), '+refs/heads/main:refs/heads/main']); return this; }
  head(): string { return this.g(['rev-parse', 'refs/heads/main']); }
  private blob(content: string): string { return this.g(['hash-object', '-w', '--stdin'], content); }
  /** Build a tree from entries with raw bytes so names like ".git" and "../x" and mode 120000 are possible. */
  private tree(entries: EvilEntry[], prefix = ''): string {
    const here = new Map<string, EvilEntry[]>(); const files: EvilEntry[] = [];
    for (const e of entries) {
      const rel = e.path.slice(prefix.length); const i = rel.indexOf('/');
      if (i < 0) files.push(e); else { const d = rel.slice(0, i); (here.get(d) ?? here.set(d, []).get(d)!).push(e); }
    }
    const recs: Array<{ name: string; bytes: Buffer }> = [];
    for (const e of files) {
      const oid = e.oid ?? this.blob(e.content ?? '');
      recs.push({ name: e.path.slice(prefix.length), bytes: Buffer.concat([Buffer.from(`${e.mode ?? '100644'} ${e.path.slice(prefix.length)}\0`), Buffer.from(oid, 'hex')]) });
    }
    for (const [d, es] of here) {
      const oid = this.tree(es, `${prefix}${d}/`);
      recs.push({ name: d + '/', bytes: Buffer.concat([Buffer.from(`40000 ${d}\0`), Buffer.from(oid, 'hex')]) });
    }
    recs.sort((a, b) => (a.name < b.name ? -1 : 1));
    const raw = Buffer.concat(recs.map((r) => r.bytes));
    return execFileSync('git', ['hash-object', '-w', '-t', 'tree', '--literally', '--stdin'], { env: { ...ENV, GIT_DIR: this.git }, input: raw, encoding: 'utf8' }).trim();
  }
  /** A commit whose tree is `entries` (plus, when `keepVictim`, everything in the current head). */
  commit(entries: EvilEntry[], opts: { keepHead?: boolean; message?: string; date?: number; author?: string } = {}): string {
    const all = [...entries];
    if (opts.keepHead) {
      const have = new Set(entries.map((e) => e.path));
      for (const l of this.g(['ls-tree', '-r', '-z', 'refs/heads/main']).split('\0').filter(Boolean)) {
        const tab = l.indexOf('\t'); const [mode, , oid] = l.slice(0, tab).split(' '); const p = l.slice(tab + 1);
        if (!have.has(p)) all.push({ path: p, mode, oid });
      }
    }
    const tree = this.tree(all);
    const parent = (() => { try { return this.g(['rev-parse', '-q', '--verify', 'refs/heads/main']); } catch { return null; } })();
    const t = `${opts.date ?? 1_760_000_000} +0000`;
    const id = execFileSync('git', ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', opts.message ?? 'x'], { env: { ...ENV, GIT_DIR: this.git, GIT_AUTHOR_DATE: t, GIT_COMMITTER_DATE: t, ...(opts.author ? { GIT_AUTHOR_NAME: opts.author, GIT_COMMITTER_NAME: opts.author } : {}) }, encoding: 'utf8' }).trim();
    this.g(['update-ref', 'refs/heads/main', id]);
    return id;
  }
  /** Bundle bytes for `tip` under the ref name the carrier expects (or another, for the tests of refused names). */
  bundle(o: { tip?: string; ref?: string; exclude?: string } = {}): { bytes: Buffer; tip: string } {
    const tip = o.tip ?? this.head();
    const ref = o.ref ?? `refs/tips/${this.hex}`;
    this.g(['update-ref', ref, tip]);
    const file = path.join(this.dir, `b-${randomBytes(4).toString('hex')}.bundle`);
    this.g(['bundle', 'create', '-q', file, ref, ...(o.exclude ? [`^${o.exclude}`] : [])]);
    return { bytes: fs.readFileSync(file), tip };
  }
  /** Deliver a bundle to a victim as the carrier's own frames (as if sealed and verified from this device). */
  async send(victim: Dev, b: { bytes: Buffer; tip: string }, o: { project?: string; claimedTip?: string; from?: string } = {}): Promise<void> {
    const sha = createHash('sha256').update(b.bytes).digest(); const id = randomBytes(16);
    const of = Math.max(1, Math.ceil(b.bytes.length / CHUNK_BYTES));
    for (let i = 0; i < of; i++) {
      const body = chunkBody({ project: o.project ?? 'p1', bundle: id, at: i * CHUNK_BYTES, total: b.bytes.length, sha, newTip: o.claimedTip ?? b.tip, baseTip: null, bytes: b.bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES) });
      await victim.transport.handleFrame({ header: { kind: KIND_CHUNK, from: Buffer.from(o.from ?? this.hex, 'hex') }, body: decode(encode(body)) });
    }
    await victim.transport.handleFrame({ header: { kind: KIND_TIP, from: Buffer.from(o.from ?? this.hex, 'hex') }, body: decode(encode(tipBody({ project: o.project ?? 'p1', tip: b.tip, count: 1, ack: false }))) });
  }
}
