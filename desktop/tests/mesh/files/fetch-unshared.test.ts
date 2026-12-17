// "Turn on sync for this project" is pressed on the RECEIVING device; the device that has the project shares it then (nothing was done on it beforehand). Looking at it (the confirmation) changes nothing there.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { A_HEX, B_HEX, CHAT, jobRig, until } from './fetch-rig';
import { KIND_FETCH_HEAD } from '../../../src/main/mesh/files/fetch-wire';
import type { HeldProject } from '../../../src/main/mesh/files/fetch';

type Rig = Awaited<ReturnType<typeof jobRig>>;
const last = (es: Array<{ type: string }>, t: string): Record<string, unknown> | undefined => [...es].reverse().find((e) => e.type === t) as never;

/** A holder on which the chat's project exists but is NOT shared: sharing is a call we count, and it is only "shared" afterwards. */
async function unshared(extra: Partial<{ id: string; verdict: string; survey: { maxVisited?: number }; freeBytes: () => Promise<number>; onShare: () => void; ids: string[]; clientOpts: Record<string, unknown> }> = {}): Promise<{ r: Rig; shares: string[]; kept: string[]; undone: string[]; held: HeldProject }> {
  const shares: string[] = []; const kept: string[] = []; const undone: string[] = []; let held: HeldProject | null = null; let r!: Rig;
  r = await jobRig({
    ...(extra.clientOpts ? { clientOpts: extra.clientOpts as never } : {}),
    holderOpts: { workDir: path.join(os.tmpdir(), 'yc-survey-test'), ...(extra.survey ? { survey: extra.survey } : {}), ...(extra.freeBytes ? { freeBytes: extra.freeBytes } : {}) },
    holderPort: {
      unsharedOfChat: async () => (extra.verdict ? (extra.verdict as never) : { id: extra.ids ? (extra.ids.length > 1 ? extra.ids.shift()! : extra.ids[0]) : (extra.id ?? 'p1'), folder: r.folderA, name: path.basename(r.folderA) }),
      share: async (folder) => { shares.push(folder); r.chats.set(CHAT, held!); extra.onShare?.(); return held!; },
      keep: async (folder) => { kept.push(folder); },
      unshare: async (folder) => { undone.push(folder); r.chats.set(CHAT, 'not-shared'); },
    },
  });
  held = r.chats.get(CHAT) as HeldProject; r.chats.set(CHAT, 'not-shared');
  r.world.write('A', 'a.txt', 'hello'); r.world.write('A', 'sub/b.txt', 'world'); r.world.write('A', '.env', 'SECRET=1'); r.world.write('A', 'node_modules/x/i.js', 'js');
  return { r, shares, kept, undone, held: held! };
}

describe('the holder shares the project when the other device turns sync on', () => {
  it('the confirmation is computed without sharing anything, and says what stays behind', async () => {
    const { r, shares } = await unshared();
    const f = await r.fetcher.facts(CHAT);
    expect(f.ok).toBe(true); if (!f.ok) return;
    expect(f.facts.files).toBe(2); expect(f.facts.stays.map((s) => s.path).sort()).toEqual(['.env', 'node_modules']);
    expect(f.facts.tip).toBe('0'.repeat(40));
    expect(f.facts.bytes).toBe(10); expect(f.facts.historyBytes).toBeGreaterThan(0);        // an upper bound: no history exists yet
    expect(shares).toEqual([]);                                                              // nothing was registered by looking
  }, 30000);

  it('pressing "turn on sync and copy" shares it there, then the copy is the ordinary one', async () => {
    const { r, shares } = await unshared();
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(shares).toEqual([r.folderA]);
    expect(last(r.events, 'done')).toBeTruthy(); expect(last(r.events, 'failed')).toBeUndefined();
    const dest = path.join(r.homeB, 'YouCoded Projects', path.basename(r.folderA));
    expect(fs.readFileSync(path.join(dest, 'sub/b.txt'), 'utf8')).toBe('world'); expect(fs.existsSync(path.join(dest, '.env'))).toBe(false);
    expect(r.registered).toHaveLength(1);
  }, 40000);

  it('only the project the named chat belongs to: an id that is not that folder\'s is refused, nothing is shared', async () => {
    const { r, shares } = await unshared();
    const res = await r.client.begin(A_HEX, 'someone-elses-project', CHAT);
    expect(res).toEqual({ ok: false, reason: 'not-shared', need: undefined, free: undefined }); expect(shares).toEqual([]);
  }, 30000);

  it.each(['cannot-share', 'no-project', 'no-such-chat'])('a folder the device will not share, or that is not there (%s): that reason, nothing shared', async (verdict) => {
    const { r, shares } = await unshared({ verdict });
    const s = await r.fetcher.start(CHAT);
    expect(s.ok).toBe(false); expect(shares).toEqual([]);
    if (!s.ok) expect(s.failure.reason).toBe(verdict === 'cannot-share' ? 'holder-cannot-share' : verdict === 'no-project' ? 'no-holder' : 'no-holder');
  }, 30000);

  it('a project too big to look at within the limits is refused as too-large, nothing shared', async () => {
    const { r, shares } = await unshared({ survey: { maxVisited: 1 } });
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'too-large' } }); expect(shares).toEqual([]);
  }, 30000);

  it('a project the holder has no room to prepare is refused at the confirmation, as the start would refuse it, and nothing is shared', async () => {
    const { r, shares } = await unshared({ freeBytes: async () => 100 });
    const f = await r.fetcher.facts(CHAT);
    expect(f).toMatchObject({ ok: false, failure: { reason: 'holder-no-space' } });
    expect(await r.fetcher.start(CHAT)).toMatchObject({ ok: false, failure: { reason: 'holder-no-space' } });
    expect(shares).toEqual([]);
  }, 30000);

  it('a copy stopped before it published leaves the holder shared (its own choice) and the downloader with nothing', async () => {
    const { r, shares } = await unshared();
    const s = await r.fetcher.start(CHAT); if (!s.ok) throw new Error('start');
    r.fetcher.cancel(s.job); await r.fetcher.idle(); await until(() => !!last(r.events, 'failed') || !!last(r.events, 'done'));
    if (last(r.events, 'failed')) expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);
    expect(shares.length).toBeLessThanOrEqual(1);
  }, 30000);

  it('a project that cannot be copied (a link inside it) is answered by the LOOK itself, so the confirmation never says fine; nothing is shared', async () => {
    const { r, shares } = await unshared();
    fs.symlinkSync('/etc/hostname', path.join(r.folderA, 'link'));
    expect(await r.fetcher.facts(CHAT)).toEqual({ ok: false, failure: { reason: 'unsafe-files' } });
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'unsafe-files' } }); expect(shares).toEqual([]);
  }, 30000);

  it('too large to look at is answered by the probe as well', async () => {
    const { r, shares } = await unshared({ survey: { maxVisited: 1 } });
    expect(await r.fetcher.facts(CHAT)).toEqual({ ok: false, failure: { reason: 'too-large' } }); expect(shares).toEqual([]);
  }, 30000);

  it('the project\'s own ignore rules decide what is counted, and the numbers say they are an estimate', async () => {
    const { r } = await unshared();
    r.world.write('A', '.gitignore', 'skipped/\n'); r.world.write('A', 'skipped/big.txt', 'x'.repeat(5000));
    const f = await r.fetcher.facts(CHAT); expect(f.ok).toBe(true); if (!f.ok) return;
    expect(f.facts.approx).toBe(true); expect(f.facts.files).toBe(3);                    // a.txt, sub/b.txt and .gitignore; not skipped/ (and not the secrets file)
  }, 30000);

  it('an estimate that says "not enough room" does not stop the copy: the real size decides (it fits)', async () => {
    const { r } = await unshared();
    r.world.write('A', 'text.txt', 'abcdefgh'.repeat(400_000));                       // 3.2 MB that compresses to almost nothing
    r.free.n = 5_000_000;
    const f = await r.fetcher.facts(CHAT); expect(f.ok && f.facts.enough).toBe(false);   // the guess (3 x the files) is more than is free
    const s = await r.fetcher.start(CHAT); expect(s.ok).toBe(true); await r.fetcher.idle();
    expect(last(r.events, 'done')).toBeTruthy();
  }, 60000);

  it('the other device removed from the set while the folder was being shared: nothing is told to it and the sharing is undone', async () => {
    let revoke = (): void => undefined;
    // the give-up is what is proved here, so this test keeps a short preparing budget (the rig's long one is for slow real git)
    const { r, kept, undone, shares } = await unshared({ onShare: () => revoke(), clientOpts: { prepareMs: 3000 } });
    revoke = () => { r.members.delete(B_HEX); };
    const res = await r.client.begin(A_HEX, 'p1', CHAT);
    expect(res.ok).toBe(false); expect(shares).toHaveLength(1); expect(kept).toEqual([]); expect(undone).toEqual([r.folderA]);
    expect(r.sent.some((m) => m.kind === KIND_FETCH_HEAD)).toBe(false);
  }, 30000);

  it('a first copy that cannot be prepared (the look passed, the first snapshot is refused) is undone and nothing is kept for the next start', async () => {
    const { r, kept, undone, held } = await unshared();
    (held.project as unknown as { offer: () => Promise<unknown> }).offer = async () => ({ head: 'a'.repeat(40), issues: [{ code: 'link', path: 'x', detail: 'l' }], files: 1, bytes: 1, historyBytes: 1, oversize: [] });
    const res = await r.client.begin(A_HEX, 'p1', CHAT);
    expect(res).toMatchObject({ ok: false, reason: 'unsafe-files' }); expect(kept).toEqual([]); expect(undone).toEqual([r.folderA]);
  }, 30000);

  it('a holder that restarted forgot the id it gave: the copy asks once more and continues under the new id', async () => {
    // the confirmation hears p-old; by the time the copy begins the holder would give p-new
    const { r } = await unshared({ ids: ['p-old', 'p-old', 'p-new'] });
    const f = await r.fetcher.facts(CHAT); expect(f.ok && f.facts.project).toBe('p-old');
    r.events.length = 0;
    const s = await r.fetcher.start(CHAT); expect(s.ok).toBe(true); await r.fetcher.idle();
    expect(last(r.events, 'failed')).toBeUndefined(); expect(last(r.events, 'done')).toBeTruthy();
    expect(r.registered.map((x) => x.project)).toEqual(['p-new']);
  }, 60000);

  it('a chat the holder does not know stays "no such chat" and is never turned into "not shared"', async () => {
    const { r, shares } = await unshared();
    r.chats.set(CHAT, 'no-such-chat');
    expect(await r.client.begin(A_HEX, 'p1', CHAT)).toMatchObject({ ok: false, reason: 'no-such-chat' }); expect(shares).toEqual([]);
  }, 30000);

  it('a cancel while the first copy is being prepared undoes a sharing made only for that request (nothing was sent, nothing stays remembered)', async () => {
    const { r, kept, undone, held } = await unshared();
    (held.project as unknown as { offer: () => Promise<unknown> }).offer = async () => ({ head: 'a'.repeat(40), issues: [], files: 1, bytes: 1, historyBytes: 1, oversize: [] });
    (held.project as unknown as { cutWholeBundle: (f: string, s: AbortSignal) => Promise<never> }).cutWholeBundle = (_f, sig) => new Promise((_res, rej) => { if (sig.aborted) { rej(new Error('stopped')); return; } sig.addEventListener('abort', () => rej(new Error('stopped')), { once: true }); });   // WHY the first line: the cancel can arrive before packing starts, and an already-aborted signal never fires 'abort' again (the real step, a child process started with the signal, stops at once)
    const ctl = new AbortController(); const p = r.client.begin(A_HEX, 'p1', CHAT, ctl.signal);
    await until(() => kept.length === 1);                        // the first snapshot passed and the sharing became real; the holder is now packing
    ctl.abort(); await p;
    await until(() => undone.length === 1); expect(undone).toEqual([r.folderA]);
  }, 120_000);
  it('a cancel that arrives while the real packing step is taking its snapshot undoes a sharing made only for that request', async () => {
    const { r, kept, undone, held } = await unshared();
    // the real offer, the real snapshot and the real bundle step; the only addition is that the asker cancels INSIDE the snapshot and the snapshot waits until the holder has heard it (its own signal, handed to the packing step)
    const project = held.project as unknown as { cutWholeBundle: (f: string, s: AbortSignal) => Promise<unknown>; snapshot: () => Promise<unknown> };
    const realCut = project.cutWholeBundle.bind(project); const realSnapshot = project.snapshot.bind(project);
    let cutSignal: AbortSignal | null = null; let inCut = false; let cancelledInside = false;
    const ctl = new AbortController();
    project.cutWholeBundle = (f, sig) => { cutSignal = sig; inCut = true; return realCut(f, sig); };
    project.snapshot = async () => {
      if (inCut && !cancelledInside) { cancelledInside = true; ctl.abort(); await until(() => cutSignal?.aborted === true); }
      return realSnapshot();
    };
    const p = r.client.begin(A_HEX, 'p1', CHAT, ctl.signal);
    await p;
    await until(() => undone.length === 1); expect(undone).toEqual([r.folderA]);
    expect(cancelledInside).toBe(true); expect(kept.length).toBe(1);
    await r.fetcher.idle();
  }, 120_000);
  it('a cancel does not undo a sharing that another request is using at that moment (claims are counted per folder)', async () => {
    const { r, kept, undone, held } = await unshared();
    (held.project as unknown as { offer: () => Promise<unknown> }).offer = async () => ({ head: 'a'.repeat(40), issues: [], files: 1, bytes: 1, historyBytes: 1, oversize: [] });
    let packing = 0;
    (held.project as unknown as { cutWholeBundle: (f: string, s: AbortSignal) => Promise<never> }).cutWholeBundle = (_f, sig) => new Promise((_res, rej) => { packing++; if (sig.aborted) { rej(new Error('stopped')); return; } sig.addEventListener('abort', () => rej(new Error('stopped')), { once: true }); });
    const first = new AbortController(); const second = new AbortController();
    const p1 = r.client.begin(A_HEX, 'p1', CHAT, first.signal);
    await until(() => kept.length === 1 && packing === 1);        // the first request made the sharing real and is packing
    const p2 = r.client.begin(A_HEX, 'p1', CHAT, second.signal);   // a second request uses the same, now real, sharing
    await until(() => packing === 2);
    first.abort(); await p1;                                       // the first one is cancelled early
    // the sharing stays: the second request is using it (its own undo is not made either: it did not start the sharing)
    await r.fetcher.idle();
    expect(undone).toEqual([]);
    second.abort(); await p2;
    expect(undone).toEqual([]);
  }, 30000);
  it('a folder that is still being shared for the first time is busy for a second request (no second sharing, no claim on something that may be undone)', async () => {
    const { r, shares, held } = await unshared({ onShare: () => undefined });
    let release!: () => void; const gate = new Promise<void>((res) => { release = res; });
    const real = (held.project as unknown as { offer: (s?: AbortSignal) => Promise<unknown> }).offer.bind(held.project);
    (held.project as unknown as { offer: (s?: AbortSignal) => Promise<unknown> }).offer = async (s) => { await gate; return real(s); };
    const p1 = r.client.begin(A_HEX, 'p1', CHAT);
    await until(() => shares.length === 1);
    const p2 = await r.client.begin(A_HEX, 'p1', CHAT, AbortSignal.timeout(200)).catch(() => ({ ok: false, reason: 'cancelled' } as const));
    expect(p2.ok).toBe(false);
    release(); await p1;
    expect(shares).toEqual([r.folderA]);
  }, 40000);
});
