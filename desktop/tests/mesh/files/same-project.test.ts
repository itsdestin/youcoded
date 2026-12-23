// "Is this the same project?": a person's answer is the only thing that combines two folders that share no history, and combining never deletes.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { CHAT, jobRig, until } from './fetch-rig';
import { FilesWorld, listFiles } from './world';

const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 600 })).not.toBeNull(); };
const reasons = async (w: FilesWorld, n: string): Promise<string[]> => (await w.devs.get(n)!.project.status()).attention.map((a) => a.reason);
/** Two folders for one project id that never shared anything (each made its own history before they met). */
async function strangers(): Promise<FilesWorld> {
  const w = new FilesWorld(['A', 'B']);
  w.offline.add('A'); w.offline.add('B');
  await w.all();
  w.write('A', 'both.txt', 'from A\n'); w.write('A', 'onlyA.txt', 'a\n');
  w.write('B', 'both.txt', 'from B\n'); w.write('B', 'onlyB.txt', 'b\n');
  for (const n of ['A', 'B']) await w.devs.get(n)!.project.pump();
  w.offline.clear();
  for (const n of ['A', 'B']) await w.devs.get(n)!.project.hello();
  for (let i = 0; i < 40; i++) await w.step();
  return w;
}
const combined = (w: FilesWorld): void => {
  expect(w.files('A')).toEqual(w.files('B'));
  for (const n of ['A', 'B']) {
    expect(w.read(n, 'onlyA.txt')).toBe('a\n'); expect(w.read(n, 'onlyB.txt')).toBe('b\n');
    expect(w.files(n).filter((f) => f.startsWith('both')).map((f) => w.read(n, f)).sort()).toEqual(['from A\n', 'from B\n']);
  }
};

describe('two copies whose histories do not match', () => {
  it('are left alone and listed as a problem until a person answers', async () => {
    const w = await strangers();
    expect(await reasons(w, 'A')).toContain('diverged');
    expect(await reasons(w, 'B')).toContain('diverged');
    expect(w.read('A', 'onlyB.txt')).toBeNull(); expect(w.read('B', 'onlyA.txt')).toBeNull();
  }, 300_000);

  it('"same project" on ONE device combines them on both: nothing replaced, nothing deleted', async () => {
    const w = await strangers();
    await w.devs.get('B')!.project.rejoinWithoutBase();
    await settle(w);
    combined(w);
    for (const n of ['A', 'B']) expect(await reasons(w, n)).not.toContain('diverged');
  }, 300_000);

  it('"same project" answered on both devices at once gives one result', async () => {
    const w = await strangers();
    await Promise.all(['A', 'B'].map((n) => w.devs.get(n)!.project.rejoinWithoutBase()));
    await settle(w);
    combined(w);
    expect((await w.heads())[0]).toBe((await w.heads())[1]);
  }, 300_000);

  it('a restart in the middle of combining finishes it, and no file becomes a deletion', async () => {
    const w = await strangers();
    await w.devs.get('B')!.project.rejoinWithoutBase();
    await w.step(); await w.step();
    await w.device('B');
    await settle(w);
    combined(w);
  }, 300_000);
});

describe('a folder is already where the copy should go', () => {
  const theirs = async (r: Awaited<ReturnType<typeof jobRig>>): Promise<string> => {
    r.world.write('A', 'a.txt', 'hello');
    const facts = await r.fetcher.facts(CHAT);
    if (!facts.ok) throw new Error(facts.failure.reason);
    fs.mkdirSync(facts.facts.destination, { recursive: true });
    fs.writeFileSync(path.join(facts.facts.destination, 'mine.txt'), 'mine');
    return facts.facts.destination;
  };

  it('the facts say so, and a start with no answer changes nothing', async () => {
    const r = await jobRig(); const dest = await theirs(r);
    const f = await r.fetcher.facts(CHAT);
    expect(f.ok && f.facts.existing).toBe(true);
    const s = await r.fetcher.start(CHAT);
    if (s.ok) await r.fetcher.idle();
    expect(listFiles(dest)).toEqual(['mine.txt']);
    expect(r.registered).toEqual([]);
  }, 60_000);

  it('"different or not sure" keeps both: the copy is named after the other device, and a second one gets a number', async () => {
    const r = await jobRig(); const dest = await theirs(r);
    fs.mkdirSync(`${dest} (from Desktop)`); fs.writeFileSync(path.join(`${dest} (from Desktop)`, 'x'), 'x');
    expect((await r.fetcher.start(CHAT, 'apart')).ok).toBe(true); await r.fetcher.idle();
    const made = `${dest} (from Desktop) 2`;
    expect(listFiles(made)).toEqual(['a.txt']);
    expect(listFiles(dest)).toEqual(['mine.txt']);
    expect(listFiles(`${dest} (from Desktop)`)).toEqual(['x']);
    expect(await r.ids.folderOf('p1')).toBe(made);
  }, 60_000);

  it('"same project" joins the folder that is there: nothing is copied over it', async () => {
    const joined: Array<{ folder: string; project: string }> = [];
    let polls = 0;
    const r = await jobRig({}, { joinExisting: async (folder, project) => { joined.push({ folder, project }); return { done: async () => ++polls > 2, leave: async () => undefined }; } });
    const dest = await theirs(r);
    expect((await r.fetcher.start(CHAT, 'combine')).ok).toBe(true); await r.fetcher.idle();
    expect(joined).toEqual([{ folder: dest, project: 'p1' }]);
    expect(listFiles(dest)).toEqual(['mine.txt']);
    expect(r.events.at(-1)).toMatchObject({ type: 'done', folder: dest });
    expect(await r.ids.folderOf('p1')).toBe(dest);
  }, 60_000);
});

describe('the app restarts before the two are combined', () => {
  it('remembers nothing: the same question is asked again', async () => {
    const r = await jobRig({}, { joinExisting: async () => ({ done: async () => false, leave: async () => undefined }) }, { retryMs: 20 });
    r.world.write('A', 'a.txt', 'hello');
    const facts = await r.fetcher.facts(CHAT); if (!facts.ok) throw new Error(facts.failure.reason);
    const dest = facts.facts.destination;
    fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'mine.txt'), 'mine');
    await r.fetcher.start(CHAT, 'combine');
    await until(() => r.events.some((e) => e.type === 'progress' && e.phase !== 'preparing'));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    expect(await r.ids.folderOf('p1')).toBeNull();
    const again = await r.newFetcher().facts(CHAT);
    expect(again.ok && again.facts.existing).toBe(true);
  }, 60_000);

  it('asked again after the merge had already happened, it still finishes', async () => {
    const w = await strangers();
    await w.devs.get('B')!.project.rejoinWithoutBase(); await settle(w);
    await w.devs.get('B')!.project.rejoinWithoutBase();
    for (let i = 0; i < 40; i++) await w.step();
    expect(await w.devs.get('B')!.project.hasJoined()).toBe(true);
    combined(w);
  }, 300_000);
});

describe('what arrives is on the disk before the history says so', () => {
  it('every incoming file is flushed before it takes its name', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 's\n'); await settle(w);
    const flushed = new Set<string>(); const named: Array<[string, string]> = [];
    const open = fs.promises.open.bind(fs.promises); const rename = fs.promises.rename.bind(fs.promises);
    const o = vi.spyOn(fs.promises, 'open').mockImplementation(async (...a: Parameters<typeof open>) => {
      const h = await open(...a); const sync = h.datasync.bind(h); h.datasync = async () => { await sync(); flushed.add(String(a[0])); }; return h;
    });
    const n = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { named.push([String(from), String(to)]); if (String(to).endsWith('new.txt')) expect(flushed.has(String(from)), 'flushed first').toBe(true); return rename(from, to); });
    w.write('A', 'sub/new.txt', 'n\n'); await settle(w);
    o.mockRestore(); n.mockRestore();
    expect(w.read('B', 'sub/new.txt')).toBe('n\n');
    expect(named.some(([, to]) => to === path.join(w.devs.get('B')!.root, 'sub', 'new.txt'))).toBe(true);
  }, 300_000);
});

describe('stopping while the two are being combined', () => {
  it('takes the registration back and leaves the folder as it was', async () => {
    let left = 0;
    const r = await jobRig({}, { joinExisting: async () => ({ done: async () => false, leave: async () => { left++; } }) }, { retryMs: 20 });
    r.world.write('A', 'a.txt', 'hello');
    const facts = await r.fetcher.facts(CHAT); if (!facts.ok) throw new Error(facts.failure.reason);
    const dest = facts.facts.destination;
    fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'mine.txt'), 'mine');
    const s = await r.fetcher.start(CHAT, 'combine'); if (!s.ok) throw new Error(s.failure.reason);
    await until(() => r.events.some((e) => e.type === 'progress' && e.phase !== 'preparing'));
    r.fetcher.cancel(s.job); await r.fetcher.idle();
    expect(r.events.at(-1)).toMatchObject({ type: 'failed', failure: { reason: 'cancelled' } });
    expect(left).toBe(1); expect(await r.ids.folderOf('p1')).toBeNull(); expect(listFiles(dest)).toEqual(['mine.txt']);
  }, 60_000);
});
