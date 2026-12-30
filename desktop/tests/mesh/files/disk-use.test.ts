// Disk cost of a synced project: files + ONE history (about 2x), not files + two histories (about 3x). See src/main/mesh/files/store-tidy.ts.
// Real git, real carrier, in-process devices; sizes are what the disk actually allocated, so there is no waiting and nothing timing-dependent.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { FilesWorld, listFiles } from './world';
import { CarrierGit } from '../../../src/main/mesh/files/git-run';
import { inspectSyncRepo } from '../../../src/main/sync-spaces/repo-trust';
import { bytesNeeded } from '../../../src/main/mesh/files/fetch-place';
import { Evil } from './evil';
import { tmp } from '../helpers';

/** Bytes the disk really holds under a folder (blocks, as `du`). */
function used(dir: string): number { let n = 0; const w = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) w(p); else if (e.isFile()) n += fs.statSync(p).blocks * 512; } }; if (fs.existsSync(dir)) w(dir); return n; }
const hidden = (root: string): string => path.join(root, '.youcoded');
const filesBytes = (root: string): number => used(root) - used(hidden(root));
const total = (root: string): number => used(root);
const ratio = (root: string): number => total(root) / filesBytes(root);
/** For a failing ratio: the hidden folder's largest files, so the run that failed says what took the space. */
const whatTookIt = (root: string): string => (fs.readdirSync(hidden(root), { recursive: true }) as string[])
  .flatMap((f) => { const s = fs.statSync(path.join(hidden(root), f)); return s.isFile() ? [{ f, bytes: s.blocks * 512 }] : []; })
  .sort((a, b) => b.bytes - a.bytes).slice(0, 12).map((x) => `${x.bytes} ${x.f}`).join(', ');

/** A project of mixed content: big incompressible files (history cannot shrink them) and many small text files. */
function fill(root: string): void {
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(root, `big${i}.bin`), randomBytes(7_000_000));
  for (let i = 0; i < 150; i++) { const d = path.join(root, 'src', `d${i % 10}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `f${i}.txt`), `file ${i}\n`.repeat(300) + randomBytes(1500).toString('hex')); }
}
const gitOf = (root: string): CarrierGit => new CarrierGit({ gitDir: path.join(hidden(root), 'sync.git'), cwd: root });
const treeOf = (root: string): Record<string, string> => Object.fromEntries(listFiles(root).map((f) => [f, fs.readFileSync(path.join(root, f)).toString('base64')]));

// WHY: these do real git work; the suite's 30 s default was crossed by a busy machine. A hang guard, not a speed limit (the longer tests name their own).
vi.setConfig({ testTimeout: 300_000 });

describe('a synced project costs about twice its size, not three times', () => {
  it('after the first copy and after several rounds of small edits, on both devices', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    fill(w.devs.get('A')!.root);
    expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    for (const n of ['A', 'B']) expect(ratio(w.devs.get(n)!.root), `${n} after the first copy; ${whatTookIt(w.devs.get(n)!.root)}`).toBeLessThanOrEqual(2.2);
    expect(Object.keys(treeOf(w.devs.get('B')!.root)).length).toBeGreaterThan(150);
    for (let r = 0; r < 5; r++) {
      const A = w.devs.get('A')!.root; const B = w.devs.get('B')!.root;
      for (let i = 0; i < 20; i++) fs.appendFileSync(path.join(A, 'src', `d${i % 10}`, `f${i}.txt`), `edit ${r}\n`);
      fs.writeFileSync(path.join(B, `note${r}.txt`), randomBytes(20_000).toString('hex'));
      expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    }
    for (const n of ['A', 'B']) {
      const root = w.devs.get(n)!.root;
      expect(ratio(root), `${n} after the rounds; ${whatTookIt(root)}`).toBeLessThanOrEqual(2.2);
      expect(fs.existsSync(path.join(hidden(root), 'mesh-remote.git')), `${n}: one history only`).toBe(false);
    }
    expect(treeOf(w.devs.get('A')!.root)).toEqual(treeOf(w.devs.get('B')!.root));
  }, 300_000);
});

describe('git does not tidy the history by itself', () => {
  // WHY: its background tidy-up beside the app's own gathering left two whole copies of the history (seen in about half of runs on a busy computer)
  it('a save starts no background tidy-up', async () => {
    const trace = path.join(tmp('trace-'), 'git.txt'); const before = process.env.GIT_TRACE2; process.env.GIT_TRACE2 = trace;
    try { const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'a.txt', 'x\n'); expect(await w.quiesce()).not.toBeNull(); }
    finally { if (before === undefined) delete process.env.GIT_TRACE2; else process.env.GIT_TRACE2 = before; }
    const ran = fs.readFileSync(trace, 'utf8');
    expect(ran).toMatch(/ start .* commit /);
    expect(ran).not.toMatch(/ start .* maintenance run /);
  }, 120_000);
});

describe('what a refused update can reach', () => {
  it('nothing: no name points at it, the history and the folder are as they were; a truncated one leaves nothing either', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'a.txt', 'mine\n'); expect(await w.quiesce()).not.toBeNull();
    const a = w.devs.get('A')!; const sync = gitOf(a.root);
    // (refs/tips are this device's own outgoing names)
    const refs = async (): Promise<string> => sync.out(['for-each-ref', 'refs/heads', 'refs/mesh']);
    const before = await refs();
    const evil = new Evil(Buffer.alloc(16, 9).toString('hex')).basedOn(a);
    evil.commit([{ path: '.git/config', content: '[core]\n\tfsmonitor = evil\n' }], { keepHead: true });   // a path the checks refuse
    await evil.send(a, evil.bundle());
    w.tick++; await a.project.pump();
    expect(a.events.some((e) => e.type === 'refused' || e.type === 'bundle-rejected')).toBe(true);
    expect(await refs()).toBe(before);
    const b = evil.bundle(); await evil.send(a, { bytes: b.bytes.subarray(0, Math.floor(b.bytes.length / 2)), tip: b.tip });
    w.tick++; await a.project.pump();
    expect(await refs()).toBe(before);
    expect(w.read('A', 'a.txt')).toBe('mine\n'); expect(fs.existsSync(path.join(a.root, '.git'))).toBe(false);
  }, 120_000);

  it('the app no longer borrows objects, so any alternates file in a history is refused', async () => {
    const dir = tmp('trust-'); const gd = path.join(dir, '.youcoded', 'sync.git'); fs.mkdirSync(path.join(gd, 'objects', 'info'), { recursive: true });
    fs.writeFileSync(path.join(gd, 'objects', 'info', 'alternates'), '/somewhere/else/objects\n');
    expect(await inspectSyncRepo(gd, dir)).toMatch(/alternates/);
  });
});

describe('the "about X needed" estimate', () => {
  it('is the larger of two histories and files plus one history (with room to spare), never less than what the copy really took', async () => {
    expect(bytesNeeded({ bytes: 100, historyBytes: 50 })).toBe(Math.ceil(150 * 1.1));
    expect(bytesNeeded({ bytes: 10, historyBytes: 50 })).toBe(Math.ceil(100 * 1.1));
    const w = new FilesWorld(['A', 'B']); await w.all(); fill(w.devs.get('A')!.root); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    const B = w.devs.get('B')!.root; const hist = used(path.join(hidden(B), 'sync.git'));
    expect(bytesNeeded({ bytes: filesBytes(B), historyBytes: hist })).toBeGreaterThanOrEqual(total(B));   // an over-estimate of what the receiving device now holds
  }, 300_000);
});
