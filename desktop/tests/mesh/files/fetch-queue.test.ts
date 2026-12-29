// A person's press while another project is copying is kept, shown as under way, and started when the one before ends (one copy runs at a time).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CHAT, jobRig, until } from './fetch-rig';
import { FilesWorld } from './world';

const B = 'native:chat-two';
type Rig = Awaited<ReturnType<typeof jobRig>>;
const jobOf = (s: unknown): string => (s as { job: string }).job;
const of = (r: Rig, job: string) => r.events.filter((e) => e.job === job);
const end = (r: Rig, job: string) => of(r, job).find((e) => e.type !== 'progress');
const journal = (r: Rig): Array<{ job: string }> => (JSON.parse(fs.readFileSync(r.journal, 'utf8')) as { jobs: Array<{ job: string }> }).jobs;

/** A second project on the other device, asked for by chat B. */
async function second(r: Rig): Promise<void> {
  const w = new FilesWorld(['C'], { projectId: 'p2' }); const c = await w.device('C'); w.write('C', 'b.txt', 'y');
  const folder = path.join(r.homeA, 'second');
  // (a folder name that is not on this disk: the rig's two devices share one computer)
  r.chats.set(B, { id: 'p2', project: c.project, folder, name: 'second' });
}

/** A copies (its pieces are held back until `go`); chat B asks for the same project, so its turn comes when A ends. */
async function twoPresses(fo: Parameters<typeof jobRig>[2] = {}, before: (r: Rig) => void = () => undefined) {
  const r = await jobRig({}, {}, fo); r.world.write('A', 'a.txt', 'x'); await second(r);
  let held = true; r.drop.push((k) => held && k === 'fetch.chunk');
  before(r);
  const a = await r.fetcher.start(CHAT); expect(a.ok).toBe(true);
  const b = await r.fetcher.start(B); expect(b.ok).toBe(true);
  return { r, a: jobOf(a), b: jobOf(b), go: () => { held = false; } };
}

describe('a second press while a project is copying', () => {
  it('waits as under way, however long, and finishes after the first: one done for each', async () => {
    let clock = Date.now();
    const { r, a, b, go } = await twoPresses({ now: () => clock });
    expect(of(r, b)).toEqual([expect.objectContaining({ type: 'progress', phase: 'preparing' })]);
    expect(await r.fetcher.start(B)).toEqual({ ok: true, job: b });   // the same press again
    clock += 30 * 24 * 3600_000;   // no limit of its own on the wait
    expect(end(r, b)).toBeUndefined();
    go(); await until(() => !!end(r, b));
    const folders = r.registered.map((x) => x.folder);
    expect(folders).toHaveLength(2); expect(new Set(folders).size).toBe(2);
    expect(end(r, a)).toMatchObject({ type: 'done' }); expect(end(r, b)).toMatchObject({ type: 'done' });
    await r.fetcher.idle(); expect(journal(r)).toEqual([]);
  }, 60_000);

  it.each(['failed', 'stopped'] as const)('starts when the first is %s', async (how) => {
    const { r, a, b, go } = await twoPresses();
    if (how === 'stopped') r.fetcher.cancel(a);
    else {   // someone's own file takes the first one's folder while it downloads
      await until(() => r.sent.some((m) => m.kind === 'fetch.chunk'));
      const taken = path.join(r.homeB, 'YouCoded Projects', 'work'); fs.mkdirSync(taken, { recursive: true }); fs.writeFileSync(path.join(taken, 'mine.txt'), 'mine');
    }
    go();
    await until(() => !!end(r, b), 60_000);
    expect(end(r, a)).toMatchObject({ type: 'failed' });
    expect(end(r, b)).toMatchObject({ type: 'done' });
  }, 90_000);

  it('Stop while it waits: told as stopped, never started, nothing left behind', async () => {
    const { r, a, b, go } = await twoPresses();
    expect(r.fetcher.cancel(b)).toBe(true);
    await until(() => !!end(r, b));
    expect(end(r, b)).toEqual({ type: 'failed', job: b, failure: { reason: 'cancelled' } });
    expect(journal(r).map((e) => e.job)).not.toContain(b);
    go(); await r.fetcher.idle();
    expect(end(r, a)).toMatchObject({ type: 'done' }); expect(of(r, b)).toHaveLength(2);
  }, 60_000);

  it('quit while it waits: it takes its turn at the next start', async () => {
    const { r, a, b, go } = await twoPresses();
    await until(() => journal(r).length === 2);
    r.fetcher.suspendAll(); await r.fetcher.idle();
    expect(journal(r).map((e) => e.job)).toContain(b);
    go();
    const next = r.newFetcher(); r.events.length = 0;
    await next.sweep();
    await until(() => !!end(r, b), 60_000);
    expect(end(r, b)).toMatchObject({ type: 'done' });
    await next.idle(); expect(journal(r)).toEqual([]);
    expect(a).not.toBe(b);
  }, 90_000);

  it('the other computer still busy when its turn comes: it keeps asking, past the limit of a first press', async () => {
    const { r, b, go } = await twoPresses({ pressWaitMs: 1 });
    const orig = r.client.begin.bind(r.client); let busy = 3;
    r.client.begin = async (...x: Parameters<typeof orig>) => (x[1] === 'p2' && busy-- > 0 ? { ok: false as const, reason: 'busy' as const } : orig(...x));
    go(); await until(() => !!end(r, b), 60_000);
    expect(end(r, b)).toMatchObject({ type: 'done' }); expect(busy).toBeLessThan(1);
  }, 90_000);

  it('another chat of the same project: by its turn the project is here, so it ends done with no second copy', async () => {
    const { r, b, go } = await twoPresses({}, (rig) => rig.chats.set(B, rig.chats.get(CHAT)!));
    go(); await until(() => !!end(r, b), 60_000);
    expect(end(r, b)).toMatchObject({ type: 'done' }); expect(r.registered).toHaveLength(1);
  }, 90_000);

  it('a screenless super-host does not queue: it looks again itself', async () => {
    const { r, a, b, go } = await twoPresses();
    r.chats.set('native:chat-three', r.chats.get(B)!);
    expect(await r.fetcher.start('native:chat-three', 'beside')).toEqual({ ok: false, failure: { reason: 'busy' } });
    // WHY the queued copy is waited out too: left running, it writes into its folder while the test's folders are removed (Windows: EBUSY)
    go(); await until(() => !!end(r, a) && !!end(r, b), 60_000); await r.fetcher.idle();
  }, 90_000);
});

describe('"Is this the same project?" answered yes while another project is copying', () => {
  async function yesWhileCopying() {
    const joined: string[] = [];
    const r = await jobRig({}, { joinExisting: async (folder) => { joined.push(folder); return { done: async () => true, leave: async () => undefined }; } });
    r.world.write('A', 'a.txt', 'x'); await second(r);
    let held = true; r.drop.push((k) => held && k === 'fetch.chunk');
    const a = await r.fetcher.start(CHAT); expect(a.ok).toBe(true);
    // the folder the second chat wants is already here and not synced
    const mine = path.join(r.homeB, 'mine'); fs.mkdirSync(mine); fs.writeFileSync(path.join(mine, 'mine.txt'), 'mine');
    r.port.chatFolder = async () => mine;
    return { r, a: jobOf(a), joined, go: () => { held = false; } };
  }
  it('the other computer only busy when it is pressed: it waits, then combines', async () => {
    const joined: string[] = [];
    const r = await jobRig({}, { joinExisting: async (folder) => { joined.push(folder); return { done: async () => true, leave: async () => undefined }; } });
    r.world.write('A', 'a.txt', 'x');
    r.port.chatFolder = async () => r.homeB; fs.writeFileSync(path.join(r.homeB, 'mine.txt'), 'mine');
    const orig = r.client.begin.bind(r.client); let busy = 2;
    r.client.begin = async (...x: Parameters<typeof orig>) => (busy-- > 0 ? { ok: false as const, reason: 'busy' as const } : orig(...x));
    const s = await r.fetcher.start(CHAT, 'combine'); await r.fetcher.idle();
    expect(end(r, jobOf(s))).toMatchObject({ type: 'done' }); expect(joined).toHaveLength(1);
  }, 60_000);

  it('without the answer it is asked, as before; with it, it waits and then combines', async () => {
    const { r, a, joined, go } = await yesWhileCopying();
    expect(await r.fetcher.start(B)).toEqual({ ok: false, failure: { reason: 'destination-exists' } });
    const b = await r.fetcher.start(B, 'combine'); expect(b.ok).toBe(true);
    expect(joined).toEqual([]);
    go(); await until(() => !!end(r, jobOf(b)), 60_000);
    expect(end(r, a)).toMatchObject({ type: 'done' });
    expect(end(r, jobOf(b))).toMatchObject({ type: 'done' }); expect(joined).toHaveLength(1);
  }, 90_000);
});

describe('nothing a person asked for is lost or held up', () => {
  it('quit before any data arrived: it continues at the next launch', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    let held = true; r.drop.push((k) => held && k === 'fetch.chunk');
    const s = await r.fetcher.start(CHAT);
    await until(() => r.sent.some((m) => m.kind === 'fetch.chunk'));
    r.fetcher.suspendAll(); await r.fetcher.idle();
    held = false; r.events.length = 0;
    const next = r.newFetcher(); expect(await next.sweep()).toMatchObject({ resumed: 1, removed: 0 });
    await until(() => !!end(r, jobOf(s)), 60_000);
    expect(end(r, jobOf(s))).toMatchObject({ type: 'done' });
  }, 90_000);

  it('a quit in the middle of "the same project" combines at the next launch, without asking again', async () => {
    let together = false; let joined = 0;
    const r = await jobRig({}, { joinExisting: async () => { joined++; return { done: async () => together, leave: async () => undefined }; } }, { retryMs: 20 });
    r.world.write('A', 'a.txt', 'x');
    r.port.chatFolder = async () => r.homeB; fs.writeFileSync(path.join(r.homeB, 'mine.txt'), 'mine');
    const s = await r.fetcher.start(CHAT, 'combine'); await until(() => joined === 1);
    r.fetcher.suspendAll(); await r.fetcher.idle();
    together = true; r.events.length = 0;
    const next = r.newFetcher(); await next.sweep();
    await until(() => !!end(r, jobOf(s)));
    expect(end(r, jobOf(s))).toMatchObject({ type: 'done' }); expect(joined).toBe(2);
    await next.idle(); expect(journal(r)).toEqual([]);
  }, 90_000);

  it('the first one\'s computer goes off: the second goes ahead; the first carries on when it is back and nothing else copies', async () => {
    let off = false;
    const { r, a, b, go } = await twoPresses({ retryMs: 20 }, (rig) => {
      // the two projects are on two computers: only the first one's goes off
      const holders = rig.port.holders;
      rig.port.holders = async (chat) => (chat === CHAT && off ? { online: [], offlineCount: 1 } : holders(chat));
      const begin = rig.client.begin.bind(rig.client);
      rig.client.begin = async (...x: Parameters<typeof begin>) => (x[1] === 'p1' && off ? { ok: false as const, reason: 'offline' as const } : begin(...x));
      const download = rig.client.download.bind(rig.client); let n = 0;
      rig.client.download = async (...x: Parameters<typeof download>) => { if (++n > 1) return download(...x); off = true; return { ok: false as const, reason: 'cut' as const }; };
    });
    go(); await until(() => !!end(r, b), 60_000);
    expect(end(r, b)).toMatchObject({ type: 'done' }); expect(end(r, a)).toBeUndefined();
    expect(of(r, a).at(-1)).toMatchObject({ type: 'progress', phase: 'waiting' });
    off = false; await until(() => !!end(r, a), 60_000);
    expect(end(r, a)).toMatchObject({ type: 'done' });
    await r.fetcher.idle(); expect(journal(r)).toEqual([]);
  }, 120_000);

  // (`waiting`: the first copy has lost its pieces and stands aside, so the second goes ahead while nothing of the first is on the disk yet)
  it.each([['copying', 'work'], ['waiting', 'work'], ['waiting', 'Work']] as const)('two different projects that want one folder name, the first %s (the second calls it "%s"): the second is asked "same project?" when it is pressed; "no" puts it beside', async (first, name) => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); await second(r);
    r.chats.set(B, { ...(r.chats.get(B) as object), folder: `/another-computer/${name}` } as never);
    let held = true; r.drop.push((k) => held && k === 'fetch.chunk');
    let off = false; const holders = r.port.holders;
    r.port.holders = async (chat) => (chat === CHAT && off ? { online: [], offlineCount: 1 } : holders(chat));
    const a = await r.fetcher.start(CHAT);
    const fa = await r.fetcher.facts(CHAT); const fb = await r.fetcher.facts(B);
    expect(fb.ok && fa.ok && fb.facts.destination.toLowerCase() === fa.facts.destination.toLowerCase()).toBe(true);
    expect(fb).toMatchObject({ facts: { existing: true } });
    expect(await r.fetcher.start(B)).toEqual({ ok: false, failure: { reason: 'destination-exists' } });
    if (first === 'waiting') { off = true; await until(() => of(r, jobOf(a)).some((e) => e.type === 'progress' && e.phase === 'waiting' && !e.queued), 60_000); }
    const b = await r.fetcher.start(B, 'apart');
    held = false; await until(() => !!end(r, jobOf(b)), 60_000);
    off = false; await until(() => !!end(r, jobOf(a)), 60_000);
    expect(end(r, jobOf(a))).toMatchObject({ type: 'done' }); expect(end(r, jobOf(b))).toMatchObject({ type: 'done' });
    expect(new Set(r.registered.map((x) => x.folder.toLowerCase())).size).toBe(2);
  }, 120_000);
});
