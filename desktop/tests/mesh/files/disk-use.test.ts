// Disk cost of a synced project: files + ONE history (about 2x), not files + two histories (about 3x). See src/main/mesh/files/store-share.ts.
// Real git, real carrier, in-process devices; sizes are what the disk actually allocated, so there is no waiting and nothing timing-dependent.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { FilesWorld, listFiles } from './world';
import { CarrierGit } from '../../../src/main/mesh/files/git-run';
import { SHARED_ALTERNATE, isLinked, link, shrinkQuarantine, materialize } from '../../../src/main/mesh/files/store-share';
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

/** A project of mixed content: big incompressible files (history cannot shrink them) and many small text files. */
function fill(root: string): void {
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(root, `big${i}.bin`), randomBytes(7_000_000));
  for (let i = 0; i < 150; i++) { const d = path.join(root, 'src', `d${i % 10}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `f${i}.txt`), `file ${i}\n`.repeat(300) + randomBytes(1500).toString('hex')); }
}
const gitOf = (root: string, which: 'sync.git' | 'mesh-remote.git'): CarrierGit => new CarrierGit({ gitDir: path.join(hidden(root), which), cwd: root });
const treeOf = (root: string): Record<string, string> => Object.fromEntries(listFiles(root).map((f) => [f, fs.readFileSync(path.join(root, f)).toString('base64')]));

/** An older install: the quarantine holds its own full copy of the history and is not linked to the history. */
async function makeOldLayout(root: string): Promise<void> {
  const mr = gitOf(root, 'mesh-remote.git');
  await fs.promises.rm(path.join(hidden(root), 'mesh-remote.git', 'objects', 'info', 'alternates'), { force: true });
  await mr.run(['fetch', '--quiet', path.join(hidden(root), 'sync.git'), '+refs/heads/main:refs/heads/main']);
  await mr.run(['repack', '-a', '-d', '-q']);
}

// WHY: these do real git work; the suite's 30 s default was crossed by a busy machine. A hang guard, not a speed limit (the longer tests name their own).
vi.setConfig({ testTimeout: 300_000 });

describe('a synced project costs about twice its size, not three times', () => {
  it('after the first copy and after several rounds of small edits, on both devices', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    fill(w.devs.get('A')!.root);
    expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    for (const n of ['A', 'B']) expect(ratio(w.devs.get(n)!.root), `${n} after the first copy`).toBeLessThanOrEqual(2.2);
    expect(Object.keys(treeOf(w.devs.get('B')!.root)).length).toBeGreaterThan(150);
    for (let r = 0; r < 5; r++) {
      const A = w.devs.get('A')!.root; const B = w.devs.get('B')!.root;
      for (let i = 0; i < 20; i++) fs.appendFileSync(path.join(A, 'src', `d${i % 10}`, `f${i}.txt`), `edit ${r}\n`);
      fs.writeFileSync(path.join(B, `note${r}.txt`), randomBytes(20_000).toString('hex'));
      expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    }
    for (const n of ['A', 'B']) {
      const root = w.devs.get(n)!.root;
      expect(ratio(root), `${n} after the rounds`).toBeLessThanOrEqual(2.2);
      // the check area keeps next to nothing of its own once everything is merged
      expect(used(path.join(hidden(root), 'mesh-remote.git')), `${n} check area`).toBeLessThan(1_500_000);
    }
    expect(treeOf(w.devs.get('A')!.root)).toEqual(treeOf(w.devs.get('B')!.root));
  }, 300_000);
});

describe('an older project (check area holding its own full copy) shrinks on its own', () => {
  it('at the next round: same history, same files, much smaller, and keeps syncing', async () => {
    const w = new FilesWorld(['A', 'B'], { extra: { tidyMinBytes: 0 } } as never); await w.all();
    fill(w.devs.get('A')!.root); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    const B = w.devs.get('B')!.root; await makeOldLayout(B);
    const before = total(B); const headBefore = await w.devs.get('B')!.project.head(); const filesBefore = treeOf(B);
    expect(ratio(B)).toBeGreaterThan(2.5);                                  // it really is the old layout now
    await w.device('B');                                                     // the app restarted on the same folder (init links the check area again)
    w.tick += 40; await w.devs.get('B')!.project.pump();                     // the next round runs the tidy pass
    expect(total(B)).toBeLessThan(before * 0.75); expect(ratio(B)).toBeLessThanOrEqual(2.2);
    expect(await w.devs.get('B')!.project.head()).toBe(headBefore); expect(treeOf(B)).toEqual(filesBefore);
    await gitOf(B, 'sync.git').run(['fsck', '--no-dangling']); await gitOf(B, 'mesh-remote.git').run(['fsck', '--no-dangling']);
    w.write('A', 'later.txt', 'x\n'); expect(await w.quiesce({ cap: 100 })).not.toBeNull(); expect(w.read('B', 'later.txt')).toBe('x\n');
  }, 300_000);
});

describe('a cut-off at any step of the shrink leaves a readable history and the same files', () => {
  for (const point of ['shrink:start', 'shrink:linked', 'shrink:pinned', 'shrink:repacked']) {
    it(`killed at ${point}, then finished by the next run`, async () => {
      const w = new FilesWorld(['A', 'B']); await w.all();
      fill(w.devs.get('A')!.root); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
      const B = w.devs.get('B')!.root; await makeOldLayout(B);
      const head = await w.devs.get('B')!.project.head(); const files = treeOf(B);
      const args = { sgit: gitOf(B, 'sync.git'), mgit: gitOf(B, 'mesh-remote.git'), mrDir: path.join(hidden(B), 'mesh-remote.git'), histDir: path.join(hidden(B), 'sync.git'), minBytes: 0 };
      await expect(shrinkQuarantine({ ...args, crash: (p) => { if (p === point) throw new Error('crash'); } })).rejects.toThrow('crash');
      // after the cut: both stores read cleanly, the history is where it was, the files did not change
      await args.sgit.run(['fsck', '--no-dangling']); await args.mgit.run(['fsck', '--no-dangling']);
      expect(await args.sgit.out(['rev-parse', 'refs/heads/main'])).toBe(head); expect(treeOf(B)).toEqual(files);
      expect((await args.mgit.run(['cat-file', '-e', `${head}^{commit}`], { ok: true })).code).toBe(0);   // the check area still reaches our head
      const done = await shrinkQuarantine(args);
      expect(done.ok).toBe(true); expect(ratio(B)).toBeLessThanOrEqual(2.2);
      await args.sgit.run(['fsck', '--no-dangling']); await args.mgit.run(['fsck', '--no-dangling']);
      expect(treeOf(B)).toEqual(files);
    }, 300_000);
  }
});

describe('what the borrowing must never allow', () => {
  it('a hostile or corrupt update still cannot reach the history: its objects stay in the check area, the history is byte-identical', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'a.txt', 'mine\n'); expect(await w.quiesce()).not.toBeNull();
    const a = w.devs.get('A')!; const sync = gitOf(a.root, 'sync.git');
    const snap = async (): Promise<string> => `${await sync.out(['for-each-ref'])}\n${await sync.out(['count-objects', '-v'])}`;
    const before = await snap();
    const evil = new Evil(Buffer.alloc(16, 9).toString('hex')).basedOn(a);
    const bad = evil.commit([{ path: '.git/config', content: '[core]\n\tfsmonitor = evil\n' }], { keepHead: true });   // a path the checks refuse
    await evil.send(a, evil.bundle());
    w.tick++; await a.project.pump();
    expect((await sync.run(['cat-file', '-e', `${bad}^{commit}`], { ok: true })).code).not.toBe(0);   // never in the history
    expect(await snap()).toBe(before);
    // a truncated bundle is refused and leaves nothing behind either
    const b = evil.bundle(); await evil.send(a, { bytes: b.bytes.subarray(0, Math.floor(b.bytes.length / 2)), tip: b.tip });
    w.tick++; await a.project.pump();
    expect(await snap()).toBe(before);
    expect(w.read('A', 'a.txt')).toBe('mine\n');
  }, 120_000);

  it('the history is never harmed by tidying the check area: objects only the check area points at stay readable in the history', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); fill(w.devs.get('A')!.root); expect(await w.quiesce({ cap: 200 })).not.toBeNull();
    const B = w.devs.get('B')!.root; const sync = gitOf(B, 'sync.git'); const mr = gitOf(B, 'mesh-remote.git');
    await shrinkQuarantine({ sgit: sync, mgit: mr, mrDir: path.join(hidden(B), 'mesh-remote.git'), histDir: path.join(hidden(B), 'sync.git'), minBytes: 0 });
    // every object the check area points at is pinned in the history, so the history's own cleanup cannot drop it
    const heads = (await mr.out(['for-each-ref', '--format=%(objectname)'])).split('\n').filter(Boolean);
    for (const h of heads) expect(await sync.out(['rev-parse', `refs/mesh-keep/${h}`])).toBe(h);
    await sync.run(['-c', 'gc.pruneExpire=now', 'gc', '--prune=now', '-q']);                 // the harshest cleanup the history could ever get
    await mr.run(['fsck', '--no-dangling']);                                                 // the check area still reads cleanly through its borrowing
  }, 300_000 /* WHY: real git repositories, 33 s here at load 60 and past 120 s inside the full run (2026-12-22); only a hang should reach it */);

  it('only the app\'s own one-line borrowing is trusted; any other alternates file is refused', async () => {
    const dir = tmp('trust-'); const gd = path.join(dir, '.youcoded', 'mesh-remote.git'); fs.mkdirSync(path.join(gd, 'objects', 'info'), { recursive: true });
    const alt = path.join(gd, 'objects', 'info', 'alternates');
    fs.writeFileSync(alt, `${SHARED_ALTERNATE}\n`);
    expect(await inspectSyncRepo(gd, dir, { allowedAlternates: SHARED_ALTERNATE })).toBeNull();
    expect(await inspectSyncRepo(gd, dir)).toMatch(/alternates/);                          // everywhere else it is still refused
    fs.writeFileSync(alt, '/somewhere/else/objects\n');
    expect(await inspectSyncRepo(gd, dir, { allowedAlternates: SHARED_ALTERNATE })).toMatch(/alternates/);
    fs.writeFileSync(alt, `${SHARED_ALTERNATE}\n/somewhere/else/objects\n`);
    expect(await inspectSyncRepo(gd, dir, { allowedAlternates: SHARED_ALTERNATE })).toMatch(/alternates/);
  });
});

describe('when borrowing is not possible the project works as before', () => {
  it('a failing link leaves the old layout: the project still syncs both ways', async () => {
    const real = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (String(to).endsWith(path.join('objects', 'info', 'alternates'))) throw new Error('no rename here'); return real(from, to); });
    try {
      const w = new FilesWorld(['A', 'B']); await w.all();
      for (const n of ['A', 'B']) expect(await isLinked(path.join(hidden(w.devs.get(n)!.root), 'mesh-remote.git'))).toBe(false);
      w.write('A', 'a.txt', 'one\n'); expect(await w.quiesce()).not.toBeNull(); expect(w.read('B', 'a.txt')).toBe('one\n');
      w.write('B', 'b.txt', 'two\n'); expect(await w.quiesce()).not.toBeNull(); expect(w.read('A', 'b.txt')).toBe('two\n');
    } finally { spy.mockRestore(); }
  }, 120_000);
  it('link() says no (and changes nothing) when the folder cannot be written', async () => {
    const d = tmp('link-'); const mr = path.join(d, 'mr.git'); const hist = path.join(d, 'sync.git');
    fs.mkdirSync(path.join(hist, 'objects'), { recursive: true }); fs.mkdirSync(path.join(mr, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(mr, 'objects', 'info'), 'a file where a folder must be');
    expect(await link(mr, hist)).toBe(false); expect(await isLinked(mr)).toBe(false);
    expect(await link(mr, path.join(d, 'no-such.git'))).toBe(false);
  });
  it('a repair of the history (which replaces it) first gives the check area its own copy back', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'a.txt', 'one\n'); expect(await w.quiesce()).not.toBeNull();
    const A = w.devs.get('A')!.root; const mrDir = path.join(hidden(A), 'mesh-remote.git');
    expect(await isLinked(mrDir)).toBe(true);
    expect(await materialize(gitOf(A, 'mesh-remote.git'), mrDir)).toBe(true);
    expect(await isLinked(mrDir)).toBe(false);
    const head = await w.devs.get('A')!.project.head();
    fs.renameSync(path.join(hidden(A), 'sync.git'), path.join(hidden(A), 'sync.git.old'));         // the history is replaced
    expect((await gitOf(A, 'mesh-remote.git').run(['cat-file', '-e', `${head}^{commit}`], { ok: true })).code).toBe(0);   // the carrier copy still holds our head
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
