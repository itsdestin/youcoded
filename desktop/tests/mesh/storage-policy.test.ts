// The storage policy (design 2.2 / 5.8) through REAL services over the in-memory relay on a virtual clock: a "recent" device lets go of a chat nobody used for 30 days, still lists it,
// and brings it back byte for byte when it is opened and a device that holds it is reachable; by name otherwise. Plus every safety rule, once as the pure decision and once end to end.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { mayLetGo, defaultMode, RECENT_MS, QUIET_MS, type LetGoFacts } from '../../src/main/mesh/storage-policy';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '1c9a3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const CHAT = `claude-code:${SESSION}`;
const DAY = 24 * 3600 * 1000;
const exchange = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`m${n}a`, 'tool_use', 'tool_use', { sessionId: SESSION }), cc.toolResult(), cc.block(`m${n}b`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;

async function bytesOf(d: Dev): Promise<Buffer> {
  const row = (await d.svc.chats()).find((r) => r.chatId === CHAT)!; const v = row.versions[0];
  return Buffer.concat(await d.svc.chatLines(v.version, 0, v.lines));
}
/** A set of devices; the first writes one chat. Returns the chat file's bytes. */
async function setup(names: string[], recent: string[]): Promise<{ file: Buffer }> {
  W = serviceWorld(names, { sweepEveryMs: 1e15 });  // the tests start every pass themselves
  for (const n of names) await W.boot(n);
  await W.devs[names[0]].svc.createSet();
  for (const n of names.slice(1)) await W.pair(names[0], n);
  await W.until(() => names.every((n) => W.devs[n].svc.status().rosterCount >= names.length + 1), 'everyone knows everyone', 90_000);
  const dir = path.join(W.devs[names[0]].claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SESSION}.jsonl`);
  fs.writeFileSync(file, Buffer.concat([...exchange(1), ...exchange(2), ...exchange(3)]));
  await W.devs[names[0]].svc.chatFeedPoke();
  for (const n of names.slice(1)) await W.until(async () => (await W.devs[n].svc.chats()).find((r) => r.chatId === CHAT)?.versions[0]?.lines === 15, `${n} holds the chat`, 5_000);
  for (const n of recent) await W.devs[n].svc.setStorageMode('recent');
  return { file: fs.readFileSync(file) };
}
/** Run a promise that needs virtual time to pass (a sweep or a fetch waits on timers). */
async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false; let val: T | undefined; let err: unknown;
  p.then((v) => { val = v; done = true; }, (e: unknown) => { err = e; done = true; });
  await W.until(() => done, 'the operation finishes', 600_000, 250);
  if (err) throw err;
  return val as T;
}
// the clock guard needs the clock to run normally for an hour after a jump before it trusts it again
const age = async (days: number): Promise<void> => { W.clock.jump(days * DAY); await W.elapse(30_000, 1_000); await W.elapse(75 * 60_000, 60_000); await W.inSync(); /* WHY: see storage-rig.ts age */ };

describe('storage policy: the rules (pure)', () => {
  const ok: LetGoFacts = { mode: 'recent', keeper: false, hostedHere: false, wroteHere: false, openNow: false, state: 'in-sync', nowMs: 100 * DAY, lastUsedMs: 10 * DAY, lastLineArrivedMs: 10 * DAY, alreadyLetGo: false, headLines: 5, bodyBytes: 1000, anchorLines: 5 };
  it('the base case may go; each safety rule alone stops it, by name', () => {
    expect(mayLetGo(ok)).toEqual({ ok: true });
    const cases: Array<[Partial<LetGoFacts>, string]> = [
      [{ keeper: true }, 'keeper'], [{ mode: 'everything' }, 'keep-everything'], [{ hostedHere: true }, 'hosted-here'], [{ wroteHere: true }, 'written-here'],
      [{ openNow: true }, 'open'], [{ state: 'pulling' }, 'not-in-sync (pulling)'], [{ lastLineArrivedMs: 100 * DAY - QUIET_MS + 1 }, 'written-recently'],
      [{ lastUsedMs: 100 * DAY - RECENT_MS }, 'used-in-last-30-days'], [{ lastUsedMs: null }, 'last-used-unknown'],
      [{ anchorLines: 0 }, 'no-anchor-holds-every-line'], [{ anchorLines: 4 }, 'no-anchor-holds-every-line'], [{ alreadyLetGo: true }, 'already-let-go'],
    ];
    for (const [change, why] of cases) { const v = mayLetGo({ ...ok, ...change }); expect(v.ok, why).toBe(false); expect(!v.ok && v.why).toBe(why); }
  });
  it('computers start on keep everything, phones on recent', () => { expect(defaultMode('linux')).toBe('everything'); expect(defaultMode('win32')).toBe('everything'); expect(defaultMode('android')).toBe('recent'); });
});

describe('storage policy: end to end', () => {
  it('a recent phone lets an old chat go (still listed), and it comes back byte for byte when opened; restart in between', async () => {
    const { file } = await setup(['A', 'B'], ['B']);
    const B0 = W.devs.B;
    expect(await bytesOf(B0)).toEqual(file);
    await W.elapse(60_000);                                     // a minute: the chat is not old
    expect((await drive(B0.svc.storageSweep())).letGo).toEqual([]);
    await age(31);
    const r = await drive(B0.svc.storageSweep());
    expect(r.letGo, `the sweep kept: ${JSON.stringify(r.kept)} refused: ${r.refused ?? 'no'}`).toEqual([CHAT]);
    // still listed, with its title and host, bodies gone
    let row = (await B0.svc.chats()).find((x) => x.chatId === CHAT)!;
    expect(row.versions[0].stored).toBe('evicted'); expect(row.hostDeviceName).toBe('A'); expect(row.lines).toBe(15);
    await expect(B0.svc.chatLines(row.versions[0].version, 0, 15)).rejects.toThrow('evicted');
    // the others are told this device no longer holds it, and it serves nothing of it (it is not a holder in anyone's reasoning)
    const hb = (await B0.svc.repHeads())[0]; expect(hb.state).toBe('refilling'); expect(hb.lines).toBe(0);
    await W.elapse(20_000, 1_000);
    expect((await W.devs.A.svc.chats()).find((x) => x.chatId === CHAT)!.versions[0].lines).toBe(15);   // the host still has everything
    // nothing comes back by itself
    await W.elapse(120_000, 5_000);
    expect(await (async () => (await B0.svc.chats()).find((x) => x.chatId === CHAT)!.versions[0].stored)()).toBe('evicted');
    // restart on the same folders: still gone, still listed
    await W.stop('B'); const B = await W.boot('B');
    await W.until(async () => (await B.svc.chats()).some((x) => x.chatId === CHAT), 'B lists the chat after a restart', 20_000);
    row = (await B.svc.chats()).find((x) => x.chatId === CHAT)!;
    expect(row.versions[0].stored).toBe('evicted');
    // opening brings every line back, identical
    await W.until(() => B.svc.status().rosterCount >= 3, 'roster', 20_000);
    await W.elapse(30_000, 1_000);
    const got = await drive(B.svc.openChat(CHAT));
    expect(got.status).toBe('restored');
    expect(await bytesOf(B)).toEqual(file);
    expect((await B.svc.chats()).find((x) => x.chatId === CHAT)!.versions[0].stored).toBe('here');
    expect(await B.svc.repVerify(Buffer.from(row.versions[0].version, 'hex'))).toBe(true);
    // opened = used: a sweep a month later than the open (not before) does not touch it while it is open
    expect((await drive(B.svc.storageSweep())).letGo).toEqual([]);
  }, 300_000);

  it('opening reports by name that nobody reachable holds it, then works once the holder is back', async () => {
    const { file } = await setup(['A', 'B'], ['B']);
    await age(31);
    expect((await drive(W.devs.B.svc.storageSweep())).letGo).toEqual([CHAT]);
    W.devs.A.carrier.setOnline(false);                          // the only holder is off
    await W.elapse(60_000, 5_000);
    const r = await drive(W.devs.B.svc.openChat(CHAT));
    expect(r).toEqual({ status: 'unreachable', holders: ['A'] });
    expect((await W.devs.B.svc.chats()).some((x) => x.chatId === CHAT)).toBe(true);   // still listed
    W.devs.A.carrier.setOnline(true);
    await W.elapse(60_000, 5_000);
    const back = await drive(W.devs.B.svc.openChat(CHAT));
    expect(back.status).toBe('restored');
    expect(await bytesOf(W.devs.B)).toEqual(file);
  }, 300_000);

  it('never the only known copy: with the keep-everything device off, nothing is let go', async () => {
    await setup(['A', 'B'], ['B']);
    await age(31);
    W.devs.A.carrier.setOnline(false); await W.elapse(30_000, 5_000);
    const r = await drive(W.devs.B.svc.storageSweep());
    expect(r.letGo).toEqual([]); expect(r.kept[CHAT]).toBe('no-anchor-holds-every-line');
    expect((await W.devs.B.svc.chats()).find((x) => x.chatId === CHAT)!.versions[0].stored).toBe('here');
  }, 300_000);

  it('two recent devices never vouch for each other (the only host being off, neither lets go)', async () => {
    await setup(['A', 'B', 'C'], ['B', 'C']);
    await age(31);
    W.devs.A.carrier.setOnline(false); await W.elapse(30_000, 5_000);
    const [rb, rc] = [await drive(W.devs.B.svc.storageSweep()), await drive(W.devs.C.svc.storageSweep())];
    expect(rb.letGo).toEqual([]); expect(rc.letGo).toEqual([]);
    expect(rb.kept[CHAT]).toBe('no-anchor-holds-every-line');
  }, 300_000);

  it('a keep-everything device and the chat host never let go; a recent host does not either', async () => {
    await setup(['A', 'B'], []);
    await age(31);
    expect((await drive(W.devs.B.svc.storageSweep())).letGo).toEqual([]);   // B is on keep everything (computer default)
    expect((await drive(W.devs.A.svc.storageSweep())).letGo).toEqual([]);
    await W.devs.A.svc.setStorageMode('recent');                              // A hosts the chat: still never
    const r = await drive(W.devs.A.svc.storageSweep());
    expect(r.letGo).toEqual([]); expect(r.kept[CHAT]).toBe('hosted-here');
    expect(await bytesOf(W.devs.A).catch(() => null)).not.toBeNull();
  }, 300_000);

  it('a lone device has no storage setting; a second device makes it appear', async () => {
    W = serviceWorld(['A', 'B'], { sweepEveryMs: 1e15 }); const A = await W.boot('A'); await W.boot('B');
    await A.svc.createSet();
    expect(A.svc.storageMode().available).toBe(false);
    await expect(A.svc.setStorageMode('recent')).rejects.toThrow('storage-setting-not-available');
    await W.pair('A', 'B');
    expect(A.svc.storageMode()).toMatchObject({ available: true, mode: 'everything', isDefault: true });
    await A.svc.setStorageMode('recent');
    await W.stop('A'); const A2 = await W.boot('A');                           // saved: a restart keeps it
    expect(A2.svc.storageMode()).toMatchObject({ mode: 'recent', isDefault: false });
  }, 120_000);

  it('the relay letting a chat go (it was full) loses nothing: the chat reaches a late device when it meets one that has it', async () => {
    W = serviceWorld(['A', 'B'], { sweepEveryMs: 1e15 }); const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'roster', 90_000);
    B.carrier.setOnline(false);                                                 // B is off while A writes
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([...exchange(1), ...exchange(2)]));
    await A.svc.chatFeedPoke(); await W.elapse(30_000, 5_000);
    // the relay let every held chat frame go (full): nothing is waiting for B there any more
    for (const g of [...W.hub.groups.keys()]) if (g.startsWith('chat.')) W.hub.releaseThrough(g, 1e9);
    B.carrier.setOnline(true);
    await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === CHAT)?.versions[0]?.lines === 10, 'B receives the chat from A directly', 180_000);
    expect(await bytesOf(B)).toEqual(fs.readFileSync(file));
  }, 300_000);
});
