// Items 2-6 of "copy this chat's project to this device": the whole job, against a REAL holder project and a REAL carrier import.
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { markMissingProjects, resetProjectHereCacheForTests } from '../../../src/main/mesh/project-here';
import { FETCH_MAX_BYTES } from '../../../src/main/mesh/files/fetch-wire';
import { DEFAULT_MAX_BUNDLE_BYTES } from '../../../src/main/mesh/files/wire';
import { ProjectFetcher } from '../../../src/main/mesh/files/fetcher';
import { A_HEX, B_HEX, CHAT, jobRig, until } from './fetch-rig';
import { listFiles } from './world';

const last = <T extends { type: string }>(es: T[], t: string): T | undefined => [...es].reverse().find((e) => e.type === t);
const noise = (n: number): Buffer => randomBytes(n);   // incompressible, so a copy of it really is several pieces
const treeOf = (root: string): string[] => listFiles(root);

describe('the phases a screen can show honestly', () => {
  it('preparing has NO byte total (the other device is still packing), downloading has the real one, checking and placing come after, each its own phase', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'hello'); fs.writeFileSync(path.join(r.folderA, 'big.bin'), randomBytes(700_000));
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    const ps = (r.events as Array<{ type: string; phase?: string; bytesTotal?: number }>).filter((e) => e.type === 'progress');
    const order = ps.map((e) => e.phase).filter((p, k, a) => p !== a[k - 1]);
    expect(order).toEqual(['preparing', 'downloading', 'checking', 'placing']);
    expect(ps.filter((e) => e.phase === 'preparing').every((e) => e.bytesTotal === 0)).toBe(true);
    expect(ps.filter((e) => e.phase === 'downloading').every((e) => (e.bytesTotal ?? 0) > 0)).toBe(true);
  }, 60000);
});

describe('where an empty folder at the chat\'s own path is filled', () => {
  it.each([
    [['work', 'thesis'], ['work', 'thesis']],
    [['.config', 'autostart'], ['YouCoded Projects', 'autostart']],
  ])('%s', async (at, goes) => {
    let folder = '';
    const r = await jobRig({}, { chatFolder: async () => folder }); r.world.write('A', 'a.txt', 'hello');
    folder = path.join(r.homeB, ...at); fs.mkdirSync(folder, { recursive: true });
    const f = await r.fetcher.facts(CHAT);
    expect(f.ok && f.facts.destination).toBe(path.join(r.homeB, ...goes));
  }, 60000);
});

describe('a project is copied here whole, and only then becomes visible', () => {
  it('copies the files, keeps secrets and generated folders behind, registers sync, and leaves nothing else beside it', async () => {
    const r = await jobRig({ homeA: (base) => base });   // A's home is above its folder: the copy lands at the same place relative to B's home
    r.world.write('A', 'a.txt', 'hello'); r.world.write('A', 'sub/deep/b.md', 'world'); r.world.write('A', '.env', 'KEY=1'); r.world.write('A', 'node_modules/x/i.js', 'js');
    const s = await r.fetcher.start(CHAT); expect(s.ok).toBe(true);
    await r.fetcher.idle();
    const done = last(r.events, 'done') as { folder: string; syncing: boolean; held: string[] };
    expect(done).toBeTruthy(); expect(r.events.some((e) => e.type === 'failed')).toBe(false);
    const dest = path.join(r.homeB, 'A', 'work');
    expect(done.folder).toBe(dest); expect(done.syncing).toBe(true);
    expect(treeOf(dest)).toEqual(['a.txt', 'sub/deep/b.md']);
    expect(fs.readFileSync(path.join(dest, 'sub/deep/b.md'), 'utf8')).toBe('world');
    expect(fs.existsSync(path.join(dest, '.youcoded', 'fetch-in-progress'))).toBe(false);
    // nothing else was left beside it (no temp folder, no parts)
    expect(fs.readdirSync(path.dirname(dest))).toEqual(['work']);
    expect(r.registered).toEqual([{ folder: dest, project: 'p1' }]);
    expect(await r.ids.folderOf('p1')).toBe(dest);
    // the history is A's: the same head, so continuous sync with A continues from here instead of "diverging"
    const mine = (await import('../../../src/main/mesh/files/git-run')).CarrierGit;
    const head = await new mine({ gitDir: path.join(dest, '.youcoded', 'sync.git'), cwd: dest }).out(['rev-parse', 'refs/heads/main']);
    expect(head).toBe(await r.world.devs.get('A')!.project.head());
    // the holder keeps nothing: its prepared copy is gone
    await until(() => r.holder.active() === 0);
    expect(fs.existsSync(r.world.devs.get('A')!.project.outDir) ? fs.readdirSync(r.world.devs.get('A')!.project.outDir) : []).toEqual([]);
  }, 30000);

  it('reports real bytes of bytes, rising, ending at the total', async () => {
    const r = await jobRig(); fs.writeFileSync(path.join(r.folderA, 'big.bin'), noise(1_200_000));
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    const dl = r.events.filter((e) => e.type === 'progress' && e.phase === 'downloading') as Array<{ bytesDone: number; bytesTotal: number }>;
    expect(dl.length).toBeGreaterThan(1);
    expect(dl.every((e, i) => i === 0 || e.bytesDone >= dl[i - 1].bytesDone)).toBe(true);
    expect(dl[dl.length - 1].bytesDone).toBe(dl[dl.length - 1].bytesTotal); expect(dl[0].bytesTotal).toBeGreaterThan(0);
    expect(last(r.events, 'done')).toBeTruthy();
  }, 30000);

  it('a project bigger than one normal bundle can hold still copies (no per-bundle cap on this path)', async () => {
    const r = await jobRig({ extraA: { maxBundleBytes: 2048 } });
    const noise = randomBytes(300_000);
    fs.writeFileSync(path.join(r.folderA, 'noise.bin'), noise);
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    const done = last(r.events, 'done') as { folder: string } | undefined; expect(done).toBeTruthy();
    expect(fs.readFileSync(path.join(done!.folder, 'noise.bin')).equals(noise)).toBe(true);
    expect(FETCH_MAX_BYTES).toBeGreaterThan(DEFAULT_MAX_BUNDLE_BYTES);
  }, 30000);

  it('lost pieces are asked for again and the copy still finishes; a piece that arrives damaged fails the check and is removed', async () => {
    const r = await jobRig(); fs.writeFileSync(path.join(r.folderA, 'big.bin'), noise(1_000_000));
    const seen = new Set<number>();
    r.drop.push((k, _f, _t, b) => { if (k === 'fetch.chunk' && !seen.has(b.index) && b.index % 2 === 0) { seen.add(b.index); return true; } return false; });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'done')).toBeTruthy(); expect(seen.size).toBeGreaterThan(0);
  }, 30000);
  it('a damaged piece fails the whole-file check; nothing is kept', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'hello');
    r.drop.push((k, _f, _t, b) => { if (k === 'fetch.chunk') { b.bytes[0] ^= 1; } return false; });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'failed')).toMatchObject({ failure: { reason: 'verify-failed' } });
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);   // not even the folder that was made for it
  }, 30000);
});

describe('an unfinished copy is never "here"', () => {
  it('while downloading, the destination does not exist, the folder list says "not here", and a cancel removes everything', async () => {
    const r = await jobRig(); fs.writeFileSync(path.join(r.folderA, 'big.bin'), noise(2_000_000));
    let seen = 0; r.drop.push((k) => { if (k === 'fetch.chunk' && ++seen > 2) return true; return false; });   // the transfer stalls after two pieces
    const s = await r.fetcher.start(CHAT); expect(s.ok).toBe(true);
    await until(() => r.events.some((e) => e.type === 'progress' && e.phase === 'downloading' && e.bytesDone > 0));
    const dest = path.join(r.homeB, 'YouCoded Projects', 'work');
    const parent = path.dirname(dest);
    expect(fs.existsSync(dest)).toBe(false);
    const temps = fs.readdirSync(parent); expect(temps.length).toBe(1); expect(temps[0]).toMatch(/^\.work\.yc-copying-/);
    expect(fs.existsSync(path.join(parent, temps[0], '.youcoded', 'fetch-in-progress'))).toBe(true);
    resetProjectHereCacheForTests();
    const rows = await markMissingProjects([{ projectPath: dest } as never]);
    expect(rows[0]).toMatchObject({ missingProject: true });
    expect(r.fetcher.cancel((s as { job: string }).job)).toBe(true);
    await r.fetcher.idle();
    expect(last(r.events, 'failed')).toMatchObject({ failure: { reason: 'cancelled' } });
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);   // the temp folder AND the folders made for it are gone
    expect(await fs.promises.readFile(r.journal, 'utf8')).toBe(JSON.stringify({ version: 1, jobs: [] }));
    await until(() => r.holder.active() === 0);
  }, 30000);

  it('a folder that carries the in-progress marker is not "here" even if it has the project name (a copy made in place)', async () => {
    const r = await jobRig(); const dir = path.join(r.homeB, 'inplace'); fs.mkdirSync(path.join(dir, '.youcoded'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.youcoded', 'fetch-in-progress'), 'x'); resetProjectHereCacheForTests();
    expect((await markMissingProjects([{ projectPath: dir } as never]))[0]).toMatchObject({ missingProject: true });
    fs.rmSync(path.join(dir, '.youcoded', 'fetch-in-progress')); resetProjectHereCacheForTests();
    expect((await markMissingProjects([{ projectPath: dir } as never]))[0].missingProject).toBeUndefined();
  });

  it('the Resume list asks about this device\'s own place for the project: a copy at a different home path is no longer "(Not Available)"', async () => {
    const r = await jobRig(); const theirs = '/home/otherdevice/Docs/Thesis'; const mine = path.join(r.homeB, 'Docs', 'Thesis'); fs.mkdirSync(mine, { recursive: true });
    resetProjectHereCacheForTests();
    expect((await markMissingProjects([{ projectPath: theirs } as never]))[0]).toMatchObject({ missingProject: true });      // without the alias the other device's path is not here
    await r.ids.alias(theirs, mine); resetProjectHereCacheForTests();
    expect((await markMissingProjects([{ projectPath: theirs } as never], Date.now, (d) => r.ids.resolve(d)))[0].missingProject).toBeUndefined();
  });

  it('a crash mid-copy is cleaned at the next launch: the half folder goes, only a copy the journal says was RENAMED gets its sync, nothing else is touched', async () => {
    const r = await jobRig(); const parent = path.join(r.homeB, 'X'); fs.mkdirSync(parent, { recursive: true });
    const temp = path.join(parent, '.p.yc-copying-0123456789abcdef'); fs.mkdirSync(path.join(temp, '.youcoded'), { recursive: true }); fs.writeFileSync(path.join(temp, 'half.txt'), 'x'); fs.writeFileSync(path.join(temp, '.youcoded', 'fetch-in-progress'), '0123456789abcdef');   // its marker names its job
    const published = path.join(parent, 'done'); fs.mkdirSync(published); fs.writeFileSync(path.join(published, 'keep.txt'), 'keep');
    const ghost = path.join(parent, 'ghost'); fs.mkdirSync(ghost); fs.writeFileSync(path.join(ghost, 'else.txt'), 'else');
    const mine = path.join(parent, 'mine'); fs.mkdirSync(mine); fs.writeFileSync(path.join(mine, 'own.txt'), 'own');   // the person's own folder at a destination whose copy never got as far as its temp folder
    const innocent = path.join(parent, '.innocent'); fs.mkdirSync(innocent);
    fs.writeFileSync(r.journal, JSON.stringify({ version: 1, jobs: [
      { job: '0123456789abcdef', temp, dest: path.join(parent, 'p'), project: 'p1', source: '/src/p' },
      { job: 'b', temp: path.join(parent, '.gone.yc-copying-fedcba9876543210'), dest: published, project: 'p2', source: '/src/done', renamed: true, tip: 'tip1', stage: 'placing' },
      // published, but the folder there is not our copy any more (another project put there): sync is NOT switched on over it
      { job: 'e', temp: path.join(parent, '.ghost.yc-copying-00000000000000ee'), dest: ghost, project: 'p5', source: '/src/ghost', renamed: true, tip: 'tip2', stage: 'placing' },
      // WHY this pins the safe behaviour: no `renamed`, temp gone, a folder at dest: it is NOT known to be ours, so sync is never switched on over it
      { job: 'd', temp: path.join(parent, '.never.yc-copying-00000000000000aa'), dest: mine, project: 'p4', source: '/src/mine' },
      { job: 'c', temp: innocent, dest: path.join(parent, 'z'), project: 'p3', source: '/src/z' },     // not shaped like a temp folder: never removed
    ] }));
    // WHY a stand-in check: a published copy is taken as ours only when its own history still ends at the head the copy was made for (a real one is built in fetch-review2)
    const heads: Record<string, string | null> = { [published]: 'tip1', [ghost]: null };
    r.port.tempProject = ((root: string) => ({ verifyHere: async () => ({ head: heads[root] ?? null, dirty: [] }) })) as never;
    const res = await r.fetcher.sweep();
    expect(res).toEqual({ removed: 1, resumedSync: 1, resumed: 0 });
    expect(fs.existsSync(temp)).toBe(false); expect(fs.existsSync(innocent)).toBe(true); expect(fs.readFileSync(path.join(published, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(mine, 'own.txt'), 'utf8')).toBe('own');
    expect(r.registered).toEqual([{ folder: published, project: 'p2' }]);
    expect(await r.ids.folderOf('p4')).toBeNull();
    const left = JSON.parse(fs.readFileSync(r.journal, 'utf8')).jobs.map((j: { job: string }) => j.job);
    expect(left).toEqual([]);                                                        // every entry is finished with; c (not shaped like a copy folder) was dropped from the list and its folder left alone
  });
  it('a finished copy is journalled as renamed only after the rename (the journal entry of a live copy has no such mark before)', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    let seen: unknown = 'unset';
    r.drop.push((k) => { if (k === 'fetch.get' && seen === 'unset') seen = JSON.parse(fs.readFileSync(r.journal, 'utf8')).jobs[0]; return false; });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(seen).not.toHaveProperty('renamed');                                    // while pieces are still moving the entry carries no mark
    expect(last(r.events, 'done')).toBeTruthy();
  }, 30000);
});

describe('refusals, all named, and nothing written on any of them', () => {
  it('destination-exists: a non-empty folder, a file or a link is never written into; an empty folder is taken', async () => {
    const r = await jobRig({ homeA: (b) => b }); r.world.write('A', 'a.txt', 'x');
    const dest = path.join(r.homeB, 'A', 'work'); fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'mine.txt'), 'mine');
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'destination-exists' } });
    expect(fs.readdirSync(dest)).toEqual(['mine.txt']); expect(fs.readFileSync(path.join(dest, 'mine.txt'), 'utf8')).toBe('mine');
    fs.rmSync(path.join(dest, 'mine.txt'));                                          // now empty: the copy may take its place
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'done')).toBeTruthy(); expect(treeOf(dest)).toEqual(['a.txt']);
  }, 30000);
  it('a destination that appears while the copy runs is not written into either (the last step refuses)', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); fs.writeFileSync(path.join(r.folderA, 'noise.bin'), noise(900_000));   // incompressible, so it is several pieces
    const dest = path.join(r.homeB, 'YouCoded Projects', 'work');
    r.drop.push((k, _f, _t, b) => { if (k === 'fetch.chunk' && b.index === 1 && !fs.existsSync(dest)) { fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'late.txt'), 'late'); } return false; });
    const st = await r.fetcher.start(CHAT); expect(st).toEqual({ ok: true, job: expect.any(String) }); await r.fetcher.idle();
    expect(last(r.events, 'failed')).toMatchObject({ failure: { reason: 'destination-exists' } });
    expect(fs.readdirSync(dest)).toEqual(['late.txt']);
    expect(fs.readdirSync(path.dirname(dest))).toEqual(['work']);                    // the temp folder is gone
  }, 30000);
  it('not-enough-space comes back before anything starts, with the numbers', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); r.free.n = 10;
    const s = await r.fetcher.start(CHAT);
    expect(s).toMatchObject({ ok: false, failure: { reason: 'not-enough-space', freeBytes: 10 } });
    expect((s as { failure: { needBytes: number } }).failure.needBytes).toBeGreaterThan(10);
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);
    const f = await r.fetcher.facts(CHAT); expect(f.ok && f.facts.enough).toBe(false);
  });
  it('holder-offline when no device that has it is on, whether nobody is on or the one that is on is silent', async () => {
    const r = await jobRig({}, { holders: async () => ({ online: [], offlineCount: 1 }) });
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'holder-offline' } });
    const r2 = await jobRig({ clientOpts: { askTries: 2 } }); r2.members.delete(B_HEX);   // silence is what is proved, so the give-up budget stays short
    r2.world.write('A', 'a.txt', 'x');
    expect(await r2.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'holder-offline' } });
  });
  it('no-holder when every device that is on says it does not have it and none is off', async () => {
    const r = await jobRig({}, { holders: async () => ({ online: [A_HEX], offlineCount: 0 }) }); r.chats.set(CHAT, 'not-shared');
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'no-holder' } });
    const r2 = await jobRig({}, { holders: async () => ({ online: [A_HEX], offlineCount: 1 }) }); r2.chats.set(CHAT, 'not-shared');
    expect(await r2.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'holder-offline' } });
  });
  it('a holder that says the project holds unsafe files is reported by that name, not as "off"', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); r.world.write('A', 'dir/a', 'x');
    r.world.devs.get('A')!.project.offer = async () => ({ head: 'a'.repeat(40), count: 1, files: 1, bytes: 1, historyBytes: 1, dropped: [], oversize: [], issues: [{ code: 'unsafe-name', path: 'p' } as never] });
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'unsafe-files' } });
  });
  it('several devices each with their own copy: the chat\'s own device first, else one that already shares it, else the first (never "copies differ")', async () => {
    const C = 'cc'.repeat(16); const D = 'dd'.repeat(16);
    const r = await jobRig({}, { holders: async () => ({ online: [A_HEX, C, D], offlineCount: 0, host: D }) });
    const info = (project: string, shared = false) => ({ ok: true as const, info: { id: 'x', ok: true, project, name: 'work', folder: '/h/work', home: '/h', tip: 'a'.repeat(40), files: 1, bytes: 1, historyBytes: 1, stays: [], staysTotal: 0, staysCut: false, shared } });
    const ask = (answer: Record<string, ReturnType<typeof info>>) => ({ ask: async (h: string) => answer[h] ?? { ok: false, reason: 'no-project' } } as never);
    const mk = (answer: Record<string, ReturnType<typeof info>>, port = r.port) => new ProjectFetcher({ port, client: ask(answer), ids: r.ids, home: r.homeB, selfHex: B_HEX, journal: r.journal, emit: () => undefined, folderIsHere: async () => false });
    const who = async (f: ProjectFetcher) => { const x = await f.facts(CHAT); return x.ok ? x.facts.project : x.failure.reason; };
    expect(await who(mk({ [A_HEX]: info('pa'), [C]: info('pc', true), [D]: info('pd') }))).toBe('pd');                    // the device the chat runs on
    expect(await who(mk({ [A_HEX]: info('pa'), [C]: info('pc', true) }))).toBe('pc');                                    // else one that already shares it
    expect(await who(mk({ [A_HEX]: info('pa'), [C]: info('pc') }))).toBe('pa');                                          // else the first by the list's order
    // an offline device that may have it beats "this device cannot share it"
    const refuse = { ok: false as const, reason: 'cannot-share' };
    const off = await jobRig({}, { holders: async () => ({ online: [A_HEX], offlineCount: 1 }) });
    const f2 = new ProjectFetcher({ port: off.port, client: { ask: async () => refuse } as never, ids: off.ids, home: off.homeB, selfHex: B_HEX, journal: off.journal, emit: () => undefined, folderIsHere: async () => false });
    expect(await f2.facts(CHAT)).toEqual({ ok: false, failure: { reason: 'holder-offline' } });
    const on = await jobRig({}, { holders: async () => ({ online: [A_HEX], offlineCount: 0 }) });
    const f3 = new ProjectFetcher({ port: on.port, client: { ask: async () => refuse } as never, ids: on.ids, home: on.homeB, selfHex: B_HEX, journal: on.journal, emit: () => undefined, folderIsHere: async () => false });
    expect(await f3.facts(CHAT)).toEqual({ ok: false, failure: { reason: 'holder-cannot-share' } });
  });
  it('a marked folder on the list is where the copy goes, except with nobody at the screen', async () => {
    const kept = '/kept/by-hand';
    const r = await jobRig({}, { markedFolder: async () => kept });
    r.world.write('A', 'a.txt', 'x');
    const at = async (beside: boolean) => { const x = await r.fetcher.facts(CHAT, undefined, beside); return x.ok ? x.facts.destination : x.failure.reason; };
    expect(await at(false)).toBe(kept);
    expect(await at(true)).not.toBe(kept);
  });
  it('too-large comes back with the numbers when even a streamed copy would pass the ceiling', async () => {
    const r = await jobRig();
    const client = { ask: async () => ({ ok: true as const, info: { id: 'x', ok: true, project: 'p1', name: 'w', folder: '/h/w', home: '/h', tip: 'a'.repeat(40), files: 1, bytes: 5, historyBytes: FETCH_MAX_BYTES, stays: [], staysTotal: 0, staysCut: false } }) };
    const f = new ProjectFetcher({ port: r.port, client: client as never, ids: r.ids, home: r.homeB, selfHex: B_HEX, journal: r.journal, emit: () => undefined, folderIsHere: async () => false });
    expect(await f.facts(CHAT)).toEqual({ ok: false, failure: { reason: 'too-large', bytes: FETCH_MAX_BYTES + 5, maxBytes: FETCH_MAX_BYTES } });
  });
  it('already-here when the folder the chat names (or its local alias) is on this device; a second start while one runs is busy', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    r.port.chatFolder = async () => r.homeB;                                          // exists
    r.synced.push(r.homeB);                                                           // ...and is synced
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'already-here' } });
    r.port.chatFolder = async () => r.folderA; r.synced.length = 0; r.drop.push((k) => k === 'fetch.chunk');
    const s = await r.fetcher.start(CHAT); expect(s.ok).toBe(true);
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'busy' } });
    r.fetcher.cancel((s as { job: string }).job); await r.fetcher.idle();
  }, 30000);
  it('a folder that is here but NOT synced is not "already here": the person is asked whether it is the same project', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    r.port.chatFolder = async () => r.homeB; fs.writeFileSync(path.join(r.homeB, 'mine.txt'), 'mine');
    expect(await r.fetcher.facts(CHAT)).toMatchObject({ ok: true, facts: { existing: true } });
  });
  it('an unknown chat and a chat with no folder are named', async () => {
    const r = await jobRig({}, { chatFolder: async (c) => (c === 'x' ? 'no-such-chat' : null) });
    expect(await r.fetcher.start('x')).toEqual({ ok: false, failure: { reason: 'chat-not-found' } });
    expect(await r.fetcher.start('y')).toEqual({ ok: false, failure: { reason: 'no-folder' } });
  });
  it('the alias maps the folder the chat records to the place it was copied to', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    const done = last(r.events, 'done') as { folder: string };
    expect(await r.ids.resolve(r.folderA)).toBe(done.folder);
    expect((await r.fetcher.start(CHAT))).toEqual({ ok: false, failure: { reason: 'already-here' } });
  }, 30000);
});

describe('"Claude Code trusts this project there" counts only from the computer the chat is on', () => {
  const CLAUDE = 'claude-code:trust-one';
  const facts = async (chat: string, host: string | null) => {
    const r = await jobRig({ holderPort: { folderTrusted: async () => true } }, { holders: async () => ({ online: [A_HEX], offlineCount: 0, host }) });
    r.world.write('A', 'a.txt', 'hello'); r.chats.set(CLAUDE, r.chats.get(CHAT)!);
    const f = await r.fetcher.facts(chat); return f.ok ? f.facts.trusted : f.failure.reason;
  };
  it('the chat is on that computer: trusted', async () => { expect(await facts(CLAUDE, A_HEX)).toBe(true); });
  it('the chat is on another computer, or nobody knows where: not trusted', async () => {
    expect(await facts(CLAUDE, B_HEX)).toBeUndefined();
    expect(await facts(CLAUDE, null)).toBeUndefined();
  });
  it('a chat that is not a Claude chat: not trusted', async () => { expect(await facts(CHAT, A_HEX)).toBeUndefined(); });
});
