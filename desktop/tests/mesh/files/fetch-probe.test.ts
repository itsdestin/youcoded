// Item 1 of "copy this chat's project": a stable project id, and device A asking device B "do you have this chat's project, how big, what stays behind".
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import { ProjectIds } from '../../../src/main/mesh/files/project-ids';
import { CarrierGit } from '../../../src/main/mesh/files/git-run';
import { findStays } from '../../../src/main/mesh/files/fetch-place';
import { tmp } from '../helpers';
import { A_HEX, B_HEX, CHAT, rig } from './fetch-rig';

describe('a stable project id', () => {
  it('a folder keeps its id across restarts, and another folder gets another one', async () => {
    const file = path.join(tmp(), 'ids.json'); const mk = () => new ProjectIds(file);
    const a1 = await mk().idFor('/x/one'); const a2 = await mk().idFor('/x/one'); const b = await mk().idFor('/x/two');
    expect(a1).toBe(a2); expect(b).not.toBe(a1); expect(a1).toMatch(/^[0-9a-f]{32}$/);
  });
  it('a project copied here keeps the id of the device it came from, and one id never lives at two folders', async () => {
    const ids = new ProjectIds(path.join(tmp(), 'ids.json'));
    const at = path.resolve('/home/me/thesis');   // as this system writes a full path
    await ids.adopt('abc123', at); await ids.adopt('abc123', at);
    expect(await ids.folderOf('abc123')).toBe(at); expect(await ids.idFor(at)).toBe('abc123');
    await expect(ids.adopt('abc123', '/elsewhere')).rejects.toThrow(/somewhere else/);
  });
  it('a file it cannot read is a loud failure, never replaced by a fresh list (every folder would get a new id)', async () => {
    const file = path.join(tmp(), 'ids.json'); fs.writeFileSync(file, '{"version":99}');
    await expect(new ProjectIds(file).idFor('/x')).rejects.toThrow(/understands/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version":99}');
  });
});

describe('the probe: what would travel and what stays behind', () => {
  it('counts what travels and names what stays behind, with the reason', async () => {
    const r = await rig({ maxFileBytes: 200 });
    r.world.write('A', 'a.txt', 'hello'); r.world.write('A', 'sub/b.txt', 'world!');
    r.world.write('A', '.env', 'KEY=1'); r.world.write('A', '.npmrc', 'x'); r.world.write('A', 'node_modules/p/i.js', 'js'); r.world.write('A', 'big.bin', 'z'.repeat(500));
    const res = await r.client.ask(A_HEX, CHAT);
    expect(res.ok).toBe(true); if (!res.ok) return;
    expect(res.info.files).toBe(2); expect(res.info.bytes).toBe(11);
    expect(res.info.project).toBe('p1'); expect(res.info.home).toBe(r.homeA); expect(res.info.folder).toBe(r.folderA);
    const stays = Object.fromEntries(res.info.stays!.map((s) => [s.path, s.why]));
    expect(stays).toEqual({ '.env': 'never-sync', '.npmrc': 'never-sync', 'node_modules': 'generated', 'big.bin': 'over-cap' });
    expect(res.info.staysTotal).toBe(4); expect(res.info.staysCut).toBe(false);
    expect(res.info.historyBytes).toBeGreaterThan(0);
  });
  it('names its reasons: no such chat, no project on this device, nothing to copy yet', async () => {
    const r = await rig();
    expect(await r.client.ask(A_HEX, 'native:other')).toEqual({ ok: false, reason: 'no-such-chat' });
    r.chats.set('native:unshared', 'not-shared');
    expect(await r.client.ask(A_HEX, 'native:unshared')).toEqual({ ok: false, reason: 'no-project' });   // not shared AND (in this rig) not a folder on this device; a project that IS here is looked at instead (fetch-unshared.test.ts)
    expect(await r.client.ask(A_HEX, CHAT)).toEqual({ ok: false, reason: 'no-project' });   // an empty project has no history
  });
  it('describes a project whose history ever held a secret (exactly as continuous sync would carry it)', async () => {
    const r = await rig(); const root = r.folderA;
    r.world.write('A', 'a.txt', 'x'); await r.world.devs.get('A')!.project.pump();
    fs.writeFileSync(path.join(root, '.npmrc'), 'token');
    const g = (args: string[]) => execFileSync('git', args, { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, GIT_DIR: path.join(root, '.youcoded', 'sync.git'), GIT_WORK_TREE: root, GIT_CONFIG_GLOBAL: '/dev/null' } });
    g(['add', '-f', '.npmrc']); g(['commit', '-q', '-m', 'old']);
    expect((await r.client.ask(A_HEX, CHAT)).ok).toBe(true);
  });
  it('only a current member of the set is served; a stranger gets nothing', async () => {
    const r = await rig({ clientOpts: { askTries: 2 } }); r.world.write('A', 'a.txt', 'x'); r.members.delete(B_HEX);   // the give-up is the thing proved here, so its budget stays small
    expect(await r.client.ask(A_HEX, CHAT)).toEqual({ ok: false, reason: 'no-answer' });
  });
  it('a lost question is asked again with the same id and a lost answer is repeated from memory, not worked out twice', async () => {
    let worked = 0;   // how many times the holder really worked the question out
    const r = await rig({ holderPort: { heldRefusal: async () => { worked++; return null; } } }); r.world.write('A', 'a.txt', 'x');
    let lost = 0; r.drop.push((k) => { if (k === 'fetch.info' && lost++ === 0) return true; return false; });
    const res = await r.client.ask(A_HEX, CHAT);
    expect(res.ok).toBe(true);
    // asked again (how many repeats depends on how long the holder's real git takes), but worked out once
    expect(r.sent.filter((s) => s.kind === 'fetch.probe').length).toBeGreaterThanOrEqual(2);
    expect(worked).toBe(1);
  });
  it('a device that is off is reported as offline, and nothing is left running on the holder', async () => {
    const r = await rig(); r.drop.push(() => false);
    const off = new (await import('../../../src/main/mesh/files/fetch')).FetchClient({ link: { sendLive: () => false } });
    expect(await off.ask(A_HEX, CHAT)).toEqual({ ok: false, reason: 'offline' });
    expect(r.holder.active()).toBe(0);
  });
});

describe('begin', () => {
  it('serves a project only for the chat that names it', async () => {
    const r = await rig(); r.world.write('A', 'a.txt', 'x'); r.chats.set('native:other', 'not-shared');
    const res = await r.client.begin(A_HEX, 'p1', 'native:other');
    expect(res).toEqual({ ok: false, reason: 'not-shared' });
    expect(r.holder.active()).toBe(0);
  });
});

describe('bounded and cancellable', () => {
  it('the search for what stays behind stops at once when told to, and stops by itself past its time or size budget', async () => {
    const root = tmp(); for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), 'x');
    const ctl = new AbortController(); ctl.abort();
    await expect(findStays(root, { oversize: [], signal: ctl.signal })).rejects.toThrow(/stopped/);
    const cut = await findStays(root, { oversize: [], maxVisited: 5 });
    expect(cut.cut).toBe(true);
  });
  it('a git call is killed when its signal fires (it ends as stopped, never as a success)', async () => {
    const root = tmp(); const g = new CarrierGit({ gitDir: path.join(root, 'x.git'), cwd: root }); const ctl = new AbortController(); ctl.abort();
    const res = await g.run(['--version'], { ok: true, signal: ctl.signal });
    expect(res.code).toBe(124);
  });
  it('an end frame cancels the request: no answer comes and nothing stays running', async () => {
    const r = await rig(); r.world.write('A', 'a.txt', 'x');
    const ctl = new AbortController();
    const p = r.client.ask(A_HEX, CHAT, ctl.signal); ctl.abort();
    expect(await p).toEqual({ ok: false, reason: 'cancelled' });
    // wait on the holder really ending (the end frame arrives a tick later and its real git must stop), not on a fixed 300 ms that a busy machine outlasted
    await vi.waitFor(() => expect(r.holder.active()).toBe(0));
  });
});

describe('a lookup that never answers cannot keep the holder busy for ever', () => {
  it('a cancelled question whose chat lookup hangs still frees the holder (nothing stays running or in flight), so the next question is not answered busy', async () => {
    let hang = true;
    const r = await rig({ holderPort: { projectOfChat: async (c: string) => { if (hang) await new Promise<never>(() => {}); return r.chats.get(c) ?? 'no-such-chat'; } } });
    r.world.write('A', 'a.txt', 'x');
    const ctl = new AbortController();
    const p = r.client.ask(A_HEX, CHAT, ctl.signal);
    await vi.waitFor(() => expect(r.holder.active()).toBe(1));
    ctl.abort(); expect(await p).toEqual({ ok: false, reason: 'cancelled' });
    await vi.waitFor(() => expect(r.holder.active()).toBe(0));
    hang = false;
    const again = await r.client.ask(A_HEX, CHAT);
    expect(again.ok).toBe(true);
  }, 60_000);
});

describe('the question "do you have this chat\'s project" asks the share guard too', () => {
  it('a project already shared on the holder that the guard would refuse is answered cannot-share with the reason, with no size offered; an allowed one is still offered', async () => {
    let verdict: 'no-local-chat' | null = 'no-local-chat'; const asked: string[] = [];
    const r = await rig({ holderPort: { heldRefusal: async (chat) => { asked.push(chat); return verdict; } } });
    fs.writeFileSync(path.join(r.folderA, 'a.txt'), 'a');
    expect(await r.client.ask(A_HEX, CHAT)).toEqual({ ok: false, reason: 'cannot-share', why: 'no-local-chat' });
    expect(asked).toEqual([CHAT]);
    verdict = null;
    const ok = await r.client.ask(A_HEX, CHAT);
    expect(ok.ok).toBe(true);
  }, 60_000);
});

// A holder that is alive but slow (a big project on a slow computer, a phone): the asker must not give up while the holder is demonstrably working.
// Scaled down: 4 tries x 100 ms stands in for the real 4 x 6 s; the holder's check takes 1.5 s, far longer than that.
describe('a holder that is alive but slow', () => {
  const slowRig = async (clientOpts: Record<string, unknown>) => {
    let release: () => void = () => undefined; const gate = new Promise<void>((res) => { release = res; });
    const r = await rig({ clientOpts: { askWaitMs: 100, askTries: 4, ...clientOpts }, holderPort: { heldRefusal: async () => { await gate; return null; } } });
    r.world.write('A', 'a.txt', 'x');
    return { r, release };
  };
  it('the asker keeps waiting while the holder says it is still working, and gets the real answer', async () => {
    const { r, release } = await slowRig({});
    const p = r.client.ask(A_HEX, CHAT);
    setTimeout(release, 1500);            // the holder finishes long after the plain 4 x 100 ms would have run out
    expect((await p).ok).toBe(true);
  });
  it('it still gives up in the usual time when nobody answers (no "still working" ever arrives)', async () => {
    const r = await rig({ clientOpts: { askWaitMs: 100, askTries: 4 } }); r.world.write('A', 'a.txt', 'x');
    r.drop.push(() => true);              // every frame is lost: silence, not slowness
    const t0 = performance.now();
    expect(await r.client.ask(A_HEX, CHAT)).toEqual({ ok: false, reason: 'no-answer' });
    expect(performance.now() - t0).toBeLessThan(5000);
  });
  it('and it has an upper bound: a holder that says "working" forever is given up on after the cap', async () => {
    const { r, release } = await slowRig({ askMaxMs: 600 });
    const t0 = performance.now();
    expect(await r.client.ask(A_HEX, CHAT)).toEqual({ ok: false, reason: 'no-answer' });
    expect(performance.now() - t0).toBeLessThan(5000);
    release();
    await vi.waitFor(() => expect(r.holder.active()).toBe(0));
  });
});
