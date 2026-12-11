// What the carrier never does with a person's files: send them to a device that did not ask, commit a half-written file as final, or turn a vanished folder (or a wiped one) into deletions everywhere.
// Also what a deletion does on the other device, and that it stays recoverable. Real GitTransport, in-process devices.
import fs from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { FilesWorld } from './world';
import { ProjectRootGone } from '../../../src/main/mesh/files/project';

const chunksTo = (w: FilesWorld, to: string): number => w.queue.filter((m) => m.to === w.hexOf(to) && m.kind === 'files.bundle-chunk').length;

describe('a project goes only to a device that said it holds it', () => {
  it('a device that never said so gets a hello and no file content; once it says so it gets the project', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A');                  // B has not registered this project at all
    w.write('A', 'a.txt', 'private\n'); w.write('A', 'sub/b.txt', 'more\n');
    for (let i = 0; i < 3; i++) { w.tick++; await w.devs.get('A')!.project.pump(); }
    expect(chunksTo(w, 'B')).toBe(0);                                           // nothing was cut or sent for B
    expect(w.queue.some((m) => m.to === w.hexOf('B') && m.kind === 'files.tip')).toBe(true);   // only the small hello
    expect(w.devs.get('A')!.project.stats.bundlesSent).toBe(0);
    await w.device('B');                                                          // B turns it on (it says hello)
    expect(await w.quiesce()).not.toBeNull();
    expect(w.read('B', 'a.txt')).toBe('private\n'); expect(w.read('B', 'sub/b.txt')).toBe('more\n');
  }, 120_000);
});

describe('a hello that is lost never leaves a device unserved', () => {
  it('every live frame is lost for a long while (hellos, tips): once frames flow again both devices converge, with edits made meanwhile on both sides', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'start.txt', 'shared start\n');
    for (let i = 0; i < 12; i++) { w.tick++; await w.deliver({ pDropLive: 1 }); for (const n of ['A', 'B']) await w.devs.get(n)!.project.pump(); }   // every hello and tip is lost: neither device has heard of the other
    expect(w.read('B', 'start.txt')).toBeNull();                                                  // and no content went to a device that has not said it holds the project
    expect(await w.quiesce()).not.toBeNull();                                                     // frames flow again: the next rounds say hello again and serve each other
    expect(w.read('B', 'start.txt')).toBe('shared start\n');
    w.write('A', 'a.txt', 'from A\n'); w.write('B', 'b.txt', 'from B\n'); expect(await w.quiesce()).not.toBeNull();
    expect(w.read('B', 'a.txt')).toBe('from A\n'); expect(w.read('A', 'b.txt')).toBe('from B\n');
  }, 120_000);
  it('only one side\'s hello is ever heard: the other still learns of it from the first content it receives', async () => {
    const w = new FilesWorld(['A', 'B']); await w.device('A'); w.write('A', 'a.txt', 'from A\n');
    for (let i = 0; i < 3; i++) { w.tick++; await w.devs.get('A')!.project.pump(); }              // A's hellos went to a B that did not exist yet
    await w.device('B'); expect(await w.quiesce()).not.toBeNull(); expect(w.read('B', 'a.txt')).toBe('from A\n');            // B turned it on later: it is served
    w.write('B', 'b.txt', 'from B\n'); expect(await w.quiesce()).not.toBeNull(); expect(w.read('B', 'a.txt')).toBe('from A\n'); expect(w.read('A', 'b.txt')).toBe('from B\n');
  }, 120_000);
});

describe('a file that is still being written is never committed as final', () => {
  it('a new file and an edit that are held back stay out of the commit and out of what is sent; they go with the next round', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'whole.txt', 'one\n'); w.write('A', 'f.txt', 'v1\n');
    expect(await w.quiesce()).not.toBeNull();
    const a = w.devs.get('A')!;
    a.project.setUnsettled(async () => ['partial.bin', 'f.txt']);
    w.write('A', 'partial.bin', 'HALF'); w.write('A', 'f.txt', 'v2-HALF'); w.write('A', 'done.txt', 'complete\n');
    expect(await w.quiesce()).not.toBeNull();
    expect(w.read('B', 'done.txt')).toBe('complete\n');                            // the stable file went
    expect(w.read('B', 'partial.bin')).toBeNull(); expect(w.read('B', 'f.txt')).toBe('v1\n');
    expect(w.git('A', ['ls-tree', '-r', '--name-only', 'refs/heads/main'])).not.toContain('partial.bin');
    expect(w.git('A', ['show', 'refs/heads/main:f.txt'])).toBe('v1');              // the history still has the last whole version
    a.project.setUnsettled(null);                                                  // the writing finished
    w.write('A', 'partial.bin', 'HALF-AND-THE-REST'); w.write('A', 'f.txt', 'v2-whole\n');
    expect(await w.quiesce()).not.toBeNull();
    expect(w.read('B', 'partial.bin')).toBe('HALF-AND-THE-REST'); expect(w.read('B', 'f.txt')).toBe('v2-whole\n');
  }, 120_000);
});

describe('a file that is held back never loses the clash rule', () => {
  it('both edit the same file, one side\'s file is still being written for several rounds: when it settles BOTH versions are kept, the same on both devices', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'f.txt', 'one\ntwo\nthree\n'); expect(await w.quiesce()).not.toBeNull();
    let held = true; w.devs.get('A')!.project.setUnsettled(async () => (held ? ['f.txt'] : []));
    w.write('A', 'f.txt', 'one\nFROM-A\nthree\n'); w.write('B', 'f.txt', 'one\nFROM-B\nthree\n');
    for (let i = 0; i < 6; i++) await w.step();                                                // A's file is held back while B's edit arrives
    held = false;
    expect(await w.quiesce()).not.toBeNull();
    expect(w.files('A')).toEqual(w.files('B')); expect(w.files('A')).toHaveLength(2);
    const texts = (n: string): string[] => w.files(n).map((f) => w.read(n, f)!).sort();
    expect(texts('A')).toEqual(['one\nFROM-A\nthree\n', 'one\nFROM-B\nthree\n']); expect(texts('B')).toEqual(texts('A'));
  }, 120_000);
  it('while a file is held back the project merges nothing (so nothing is decided without it), and takes the other device\'s update the round after the hold ends', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); w.write('A', 'f.txt', 'x\n'); expect(await w.quiesce()).not.toBeNull();
    let held = true; w.devs.get('A')!.project.setUnsettled(async () => (held ? ['f.txt'] : []));
    w.write('B', 'g.txt', 'from B\n');
    let heldSeen = 0; for (let i = 0; i < 8; i++) { w.tick++; await w.deliver(); heldSeen += (await w.devs.get('A')!.project.pump()).held ?? 0; await w.devs.get('B')!.project.pump(); }
    expect(heldSeen).toBeGreaterThan(0); expect(w.read('A', 'g.txt')).toBeNull();
    held = false; expect(await w.quiesce()).not.toBeNull(); expect(w.read('A', 'g.txt')).toBe('from B\n');
  }, 60_000);
});

describe('a folder that is gone or wiped never becomes deletions', () => {
  async function shared() {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'a.txt', 'a\n'); w.write('A', 'dir/b.txt', 'b\n'); w.write('A', 'dir/c.txt', 'c\n');
    expect(await w.quiesce()).not.toBeNull();
    return w;
  }
  it('empty apart from the hidden folder: the round refuses, nothing is committed, the other device keeps everything', async () => {
    const w = await shared(); const a = w.devs.get('A')!; const before = await a.project.head();
    for (const n of fs.readdirSync(a.root)) if (n !== '.youcoded') fs.rmSync(path.join(a.root, n), { recursive: true, force: true });
    const err = await a.project.pump().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectRootGone); expect((err as ProjectRootGone).why).toBe('empty');
    expect(await a.project.head()).toBe(before);
    for (let i = 0; i < 3; i++) { w.tick++; await w.deliver(); await w.devs.get('B')!.project.pump(); }
    expect(w.files('B')).toEqual(['a.txt', 'dir/b.txt', 'dir/c.txt']);
  }, 120_000);
  it('missing (an unmounted disk, a moved folder): the round refuses, and when the folder is back everything carries on', async () => {
    const w = await shared(); const a = w.devs.get('A')!; const before = await a.project.head();
    const moved = `${a.root}-away`; fs.renameSync(a.root, moved);
    const err = await a.project.pump().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectRootGone); expect((err as ProjectRootGone).why).toBe('missing');
    fs.renameSync(moved, a.root);
    w.write('A', 'later.txt', 'x\n');
    expect(await w.quiesce()).not.toBeNull();
    expect(w.read('B', 'later.txt')).toBe('x\n'); expect(w.read('B', 'a.txt')).toBe('a\n');
    expect(await a.project.head()).not.toBe(before);
  }, 120_000);
  it('a brand-new empty project (no history yet) is not an error', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    await expect(w.devs.get('A')!.project.pump()).resolves.toBeTruthy();
  }, 60_000);
});

describe('a very large deletion waits until the folder has been quiet for a minute', () => {
  async function many(count: number) {
    const w = new FilesWorld(['A', 'B']); await w.all();
    for (let i = 0; i < count; i++) w.write('A', `f${String(i).padStart(3, '0')}.txt`, `file ${i}\n`);
    expect(await w.quiesce()).not.toBeNull();
    return w;
  }
  const pumpA = async (w: FilesWorld, ticks: number) => { w.tick += ticks; return w.devs.get('A')!.project.pump(); };   // one world tick is two seconds on the project's clock
  it('more than half of the files and more than twenty: held, then sent once the folder has been unchanged for 60 s', async () => {
    const w = await many(30); const a = w.devs.get('A')!; const before = await a.project.head();
    for (let i = 0; i < 25; i++) w.rm('A', `f${String(i).padStart(3, '0')}.txt`);
    const r1 = await pumpA(w, 1); expect(r1.braked).toBe(25); expect(await a.project.head()).toBe(before);
    const r2 = await pumpA(w, 10); expect(r2.braked).toBe(25);                      // 20 s: still waiting
    expect(a.log.some((l) => l.includes('holding a large deletion'))).toBe(true);
    const r3 = await pumpA(w, 25); expect(r3.braked).toBeUndefined();               // 70 s since the first look: goes
    expect(await a.project.head()).not.toBe(before);
    expect(await w.quiesce()).not.toBeNull(); expect(w.files('B')).toHaveLength(5);
    expect(a.log.some((l) => l.includes('sending the large deletion'))).toBe(true);
  }, 120_000);
  it('another change while it waits starts the minute again (a branch switch that is still writing)', async () => {
    const w = await many(30); const a = w.devs.get('A')!;
    for (let i = 0; i < 25; i++) w.rm('A', `f${String(i).padStart(3, '0')}.txt`);
    expect((await pumpA(w, 1)).braked).toBe(25);
    w.rm('A', 'f025.txt');                                                           // one more file goes: the tree is still moving
    expect((await pumpA(w, 20)).braked).toBe(26);                                    // 40 s after the first look, but the clock restarted
    expect((await pumpA(w, 20)).braked).toBe(26);                                    // 40 s after the restart
    expect((await pumpA(w, 15)).braked).toBeUndefined();
  }, 120_000);
  it('twenty files or fewer, or half or fewer, go at once', async () => {
    const few = await many(30);
    for (let i = 0; i < 20; i++) few.rm('A', `f${String(i).padStart(3, '0')}.txt`);   // 20 of 30: more than half but not more than twenty
    expect((await pumpA(few, 1)).braked).toBeUndefined();
    const half = await many(100);
    for (let i = 0; i < 50; i++) half.rm('A', `f${String(i).padStart(3, '0')}.txt`);  // exactly half
    expect((await pumpA(half, 1)).braked).toBeUndefined();
  }, 120_000);
});

describe('a repository inside the project', () => {
  it('the real snapshot refuses it as unsafe (the same word the look before sharing gives), and nothing is sent', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all(); await w.quiesce();
    const nested = path.join(w.devs.get('A')!.root, 'vendor', 'lib'); fs.mkdirSync(nested, { recursive: true }); execFileSync('git', ['init', '-q', nested]); w.write('A', 'vendor/lib/x.txt', 'x\n'); w.write('A', 'ok.txt', 'ok\n');
    execFileSync('git', ['-C', nested, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'add', '-A']); execFileSync('git', ['-C', nested, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'x']);
    const r = await w.devs.get('A')!.project.pump();
    expect(r.sent).toBe(0);
    const ev = w.devs.get('A')!.events.find((e) => e.type === 'unsafe-outgoing');
    expect(ev && 'issues' in ev ? ev.issues.map((i) => i.code) : []).toContain('link');
  }, 60_000);
});

describe('what a deletion does on the other device, and that it stays recoverable', () => {
  it('a file the other device did NOT change is removed there; one it DID change is kept (the edit wins); the deleted version stays in the hidden history of both devices', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'plain.txt', 'plain\n'); w.write('A', 'edited.txt', 'e1\n'); w.write('A', 'keep.txt', 'stays\n');
    expect(await w.quiesce()).not.toBeNull();
    const oldHead = await w.devs.get('A')!.project.head();
    w.rm('A', 'plain.txt'); w.rm('A', 'edited.txt'); w.write('B', 'edited.txt', 'e1\nchanged on B\n');
    expect(await w.quiesce()).not.toBeNull();
    for (const n of ['A', 'B']) {
      expect(w.read(n, 'plain.txt')).toBeNull();                                      // not changed on the receiver: gone
      expect(w.read(n, 'edited.txt')).toBe('e1\nchanged on B\n');                     // changed on the receiver: kept, and it comes back on the deleter too
      expect(w.git(n, ['show', `${oldHead}:plain.txt`])).toBe('plain');               // the deleted file is still in the history
    }
  }, 120_000);
});
