// A full disk during a move: a message that could not be saved is never lost or shown as moved, and a move that could not be saved leaves the chat running where it was.
// Real services (in-memory relay, virtual clock). Either of a computer's two Mesh writers (the message store, the chat copy it places) can be made full (ENOSPC).
// Run: nice -n 15 npx vitest run tests/mesh/move-disk-full.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { realFs, type Fs, type FileLike } from '../../src/main/mesh/store/fsio';
import { serviceWorld } from './service-world';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { failureWords } from '../../src/renderer/components/mesh/mesh-words';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMoveHost(null); await W?.stopAll(); });

const SESSION = '7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const full = (): never => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
/** A disk that can be filled: reads, renames and deletes keep working, as on a real full disk. */
function fillable(state: { full: boolean }): Fs {
  const wrap = (f: FileLike): FileLike => ({ write: async (b, p) => (state.full ? full() : f.write(b, p)), read: (p, n) => f.read(p, n), size: () => f.size(), truncate: (n) => f.truncate(n), sync: () => f.sync(), close: () => f.close() });
  return { ...realFs, open: async (p, o) => { if (state.full && o.create && !(await realFs.exists(p))) full(); return wrap(await realFs.open(p, o)); }, mkdir: async (p) => { if (state.full && !(await realFs.exists(p))) full(); await realFs.mkdir(p); } };
}
const chatFiles = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)) : []);
const holds = (d: Dev, words: string): boolean => chatFiles(d.claudeDir).some((f) => fs.readFileSync(f, 'utf8').includes(words));

type Which = 'store' | 'copy' | 'both';
async function rig(which: Which = 'both', room: { A?: () => number; B?: () => number } = {}) {
  W = serviceWorld(['A', 'B']);
  const disk = { A: { full: false }, B: { full: false } };
  const fill = (s: { full: boolean }) => ({ ...(which === 'copy' ? {} : { storeFs: fillable(s) }), ...(which === 'store' ? {} : { chatFs: fillable(s) }) });
  const free = (f?: () => number) => ({ freeBytes: async () => f?.() ?? 1e12 });
  const A = await W.boot('A', { ...fill(disk.A), ...free(room.A) }); const B = await W.boot('B', { ...fill(disk.B), ...free(room.B) });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
  let runsOn: Dev | null = A; let target: Dev = B; const at = { end: null as null | (() => void) };
  bindMeshHost({ sessionIdForChat: (c: string) => (c === CHAT && runsOn ? 's1' : null), chatIdForSession: () => CHAT, instanceOf: () => null, open: async () => ({ ok: true }), call: async () => ({}), closeChat: async () => undefined } as never);
  bindMoveHost({
    hasSession: (c) => c === CHAT && !!runsOn && (/ensureRunning/.test(new Error().stack ?? '') ? runsOn === target : true), replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async () => { at.end?.(); if (runsOn !== target) runsOn = null; return { windowId: 7 }; },
    canStart: async () => null,
    // the start comes up on whichever computer holds the chat: the target after a hand-over, the sender when the move failed and it opens it again
    startSession: async (a) => {
      for (const d of [B, A]) {
        if ((await d.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName !== d.name || !chatFiles(d.claudeDir).some((x) => path.basename(x) === `${a.sessionId}.jsonl`)) continue;
        runsOn = d; await d.svc.chatFeedPoke().catch(() => undefined); return true;
      }
      return false;
    },
  });
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SESSION}.jsonl`);
  const say = async (words: string): Promise<void> => { fs.appendFileSync(file, Buffer.concat([cc.user(words, { sessionId: SESSION, cwd: os.tmpdir() }), cc.block(`r-${words}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()])); await A.svc.chatFeedPoke().catch(() => undefined); };
  await say('FIRST');
  await W.until(async () => (await B.svc.chats()).some((x) => x.chatId === CHAT && x.hostDeviceName === 'A'), 'B lists the chat', 30_000);
  await W.elapse(20_000, 2_000);
  const finish = async <T,>(p: Promise<T>): Promise<T> => { let done = false; const q = p.finally(() => { done = true; }); await W.until(() => done, 'the move answers', 300_000, 500); return q; };
  const move = (): Promise<unknown> => finish(A.svc.moveChatTo(B.svc.status().deviceId, CHAT));
  const state = async () => ({ runs: runsOn === A ? 'A' : runsOn === B ? 'B' : null, hostOnA: (await A.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName, hostOnB: (await B.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName, heldOnA: A.svc.sendHeld(CHAT), heldOnB: B.svc.sendHeld(CHAT), onA: holds(A, 'SECOND'), onB: holds(B, 'SECOND') });
  return { A, B, disk, say, move, finish, state, at };
}

describe.each(['store', 'copy', 'both'] as const)('a full disk during a move (%s cannot be written)', (which) => {
  const untouched = { runs: 'A', hostOnA: 'A', hostOnB: 'A', heldOnA: null };
  it('the receiving computer is full: the move is refused, no message is lost, and with room again it runs there whole', async () => {
    const x = await rig(which);
    x.disk.B.full = true;
    await x.say('SECOND');
    const r = await x.move();
    expect(r).toMatchObject({ ok: false });
    expect(holds(x.A, 'SECOND')).toBe(true);
    // Only the copy failing (the message store still writes) is found after the hand-over: the chat has moved and runs nowhere until there is room.
    if (which !== 'copy') expect(await x.state()).toMatchObject(untouched);
    x.disk.B.full = false; await W.elapse(60_000, 5_000);
    const to = which === 'copy' ? x.B : null;
    if (to) expect(await x.finish(to.svc.moveChatTo(to.svc.status().deviceId, CHAT))).toMatchObject({ ok: true });
    else expect(await x.move()).toMatchObject({ ok: true });
    expect(await x.state()).toMatchObject({ runs: 'B', hostOnA: 'B', hostOnB: 'B', onB: true });
  }, 400_000);
  it('the computer running the chat is full: it does not move without its last message; with room again it moves whole', async () => {
    const x = await rig(which);
    x.disk.A.full = true;
    await x.say('SECOND');
    const r = await x.move();
    if (!(r as { ok: boolean }).ok) expect(await x.state()).toMatchObject(untouched);
    x.disk.A.full = false; await W.elapse(60_000, 5_000);
    if (!(r as { ok: boolean }).ok) expect(await x.move()).toMatchObject({ ok: true });
    expect(await x.state()).toMatchObject({ runs: 'B', onB: true });
  }, 400_000);
  it('the running computer fills up as the hand-over is written: the chat it had closed is opened there again', async () => {
    const x = await rig(which);
    await x.say('SECOND'); await W.elapse(20_000, 2_000);
    x.at.end = () => { x.disk.A.full = true; };
    const r = await x.move();
    if (!(r as { ok: boolean }).ok) expect(await x.state()).toMatchObject(untouched);
    else expect(await x.state()).toMatchObject({ runs: 'B', onB: true });
  }, 400_000);
  it('the receiving computer fills up as the hand-over reaches it: no message is lost, and with room it can be continued there', async () => {
    const x = await rig(which);
    await x.say('SECOND'); await W.elapse(20_000, 2_000);
    x.at.end = () => { x.disk.B.full = true; };
    await x.move();
    expect(holds(x.A, 'SECOND')).toBe(true);
    x.at.end = null; x.disk.B.full = false; await W.elapse(60_000, 5_000);
    if ((await x.state()).runs === null) expect(await x.finish(x.B.svc.moveChatTo(x.B.svc.status().deviceId, CHAT))).toMatchObject({ ok: true });
    expect(await x.state()).toMatchObject({ runs: 'B', onB: true });
  }, 400_000);
});

describe('a computer without room for the chat that would move to it', () => {
  it('says so before anything is closed: the chat goes on where it was, and moves once there is room', async () => {
    let free = 5 * 1024 * 1024;
    const x = await rig('copy', { B: () => free });
    let ended = 0; x.at.end = () => { ended++; };
    await x.say('SECOND');
    expect(await x.move()).toEqual({ ok: false, reason: 'error', detail: `no-room:${free}` });
    expect(ended, 'the running program was never closed').toBe(0);
    // what the window is told: "on this device" only when this is the device without room
    x.A.svc.devicesOnline = async () => [x.B.svc.status().deviceId];
    const shown = await x.finish(new MeshDevicesUi(x.A.svc).moveChat({ chatId: CHAT, to: x.B.svc.status().deviceId }));
    expect(shown).toEqual({ ok: false, failure: { reason: 'no-room', detail: free, on: 'B' } });
    expect(failureWords({ reason: 'no-room', detail: free, on: 'B' })).toEqual({ message: 'Not enough room. 5.2 MB free on B.' });
    expect(failureWords({ reason: 'no-room', detail: free })).toEqual({ message: 'Not enough room. 5.2 MB free on this device.' });
    expect(await x.state()).toMatchObject({ runs: 'A', hostOnA: 'A', hostOnB: 'A', heldOnA: null });
    free = 1e12;
    expect(await x.move()).toMatchObject({ ok: true });
    expect(await x.state()).toMatchObject({ runs: 'B', onB: true });
  }, 400_000);
  it('free space that cannot be read never stops a move', async () => {
    const x = await rig('copy', { B: () => { throw new Error('statfs failed'); } });
    await x.say('SECOND');
    expect(await x.move()).toMatchObject({ ok: true });
  }, 400_000);
  it('a disk that fills after the check: the computer the chat went to says there is not enough room, not that no session appeared', async () => {
    const x = await rig('copy', { B: () => 3 * 1024 * 1024 * 1024 });
    await x.say('SECOND'); await W.elapse(20_000, 2_000);
    x.at.end = () => { x.disk.B.full = true; };
    expect(await x.move()).toMatchObject({ ok: false, reason: 'cannot-start', detail: 'Not enough room. 3.2 GB free on B.' });
    expect((await x.B.svc.startFailedOf(CHAT))?.detail).toBe('Not enough room. 3.2 GB free on this device.');
    expect(x.B.svc.noRoomFor(CHAT)).toBe(3 * 1024 * 1024 * 1024);
    x.at.end = null; x.disk.B.full = false; await W.elapse(60_000, 5_000);
    expect(x.B.svc.noRoomFor(CHAT), 'forgotten once the copy is written').toBeUndefined();
  }, 400_000);
});
