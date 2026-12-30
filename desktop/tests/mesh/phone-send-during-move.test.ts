// One writer per chat, the last check: a message typed on a PHONE (a device that only watches the chat) while the chat is being moved is delivered EXACTLY ONCE, and only to the device that runs the chat when it is delivered.
// Real services and routers (in-memory relay, virtual clock), the REAL shared handler for typed text (ipc/session.ts `session:claude-control`, with its move hold); the app's session code is a counting stand-in.
// Covered: sent while sends are held; sent just after the takeover, before the phone has heard of it; a move that fails (the message goes to the original holder). In each, the refused send is not delivered anywhere
// (the phone keeps the text), and the person's second try, with the same send id, is delivered once.
// Run: nice -n 15 npx vitest run tests/mesh/phone-send-during-move.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatMover } from '../../src/main/mesh/move-chat';
import { cc } from './support/store/fixtures';
import { bindMeshHost, bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindSessionOps } from '../../src/main/ipc/session';
import { findChannel } from '../../src/main/ipc/channel-table';
import { SessionRecords } from '../../src/main/session-record';
import { openSession } from '../../src/main/session-open';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); bindMoveHost(null); bindSessionOps(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const CHAT = `claude-code:${SESSION}`;
const SEND_ID = 'send-phone-0123456789abc';
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const files = (dir: string): string[] => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)) : [];

async function rig(o: { fails?: boolean } = {}) {
  W = serviceWorld(['A', 'B', 'P']);
  const A = await W.boot('A'); const B = await W.boot('B'); const P = await W.boot('P');
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'P');
  await W.until(() => [A, B, P].every((d) => d.svc.status().rosterCount >= 4), 'everyone knows everyone', 90_000);
  const hex = { A: A.svc.status().deviceId, B: B.svc.status().deviceId, P: P.svc.status().deviceId };
  // (devicesOnline left alone)

  let runsOn: Dev | null = A; let target: Dev | null = A; let release: () => void = () => undefined; let gating = false;
  const gate = new Promise<void>((r) => { release = r; });
  const sidOf = (): string => (runsOn === A ? 'sA' : 'sB');
  const delivered: Array<{ sid: string; text: string; sendId: string }> = [];
  const records = new SessionRecords(); records.open('sA'); records.open('sB');
  bindSessionOps({ sessionManager: { control: async (sid: string, req: { text: string; sendId: string }) => { delivered.push({ sid, text: req.text, sendId: req.sendId }); return { status: 'accepted' }; }, isControlReady: () => false }, liveFacts: undefined } as never);
  // the shared "is a message held" check asks the device that runs the chat now
  setActiveMeshUi({ sendHeld: (c: string) => (runsOn ?? A).svc.sendHeld(c) } as never);
  bindMeshHost({
    sessionIdForChat: (c: string) => (c === CHAT && runsOn && (/chatInUse/.test(new Error().stack ?? '') ? runsOn === target : true) ? sidOf() : null),
    chatIdForSession: (s: string) => ((s === 'sA' || s === 'sB') && runsOn ? CHAT : null), instanceOf: () => null,
    open: (sid: string) => openSession({ records, knows: () => true, page: async () => ({ events: [], hasMore: false, cursor: null } as never), native: () => null }, { sessionId: sid }, { remote: true }),
    // a phone's typed text reaches the app through the SAME shared handler a window's does
    call: async (peer: unknown, channel: string, payload: unknown) => findChannel(channel)!.handler(payload as never, { runtime: { records }, door: 'peer' } as never),
    closeChat: async () => undefined,
  } as never);
  bindMoveHost({
    hasSession: (c) => c === CHAT && !!runsOn && (/ensureRunning/.test(new Error().stack ?? '') ? runsOn === target : true), replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    // (the old program's quit is where the move is held, and where it fails: both happen while sends are held. A failed one leaves nothing going to B)
    endSession: async () => { if (gating) { await gate; if (o.fails) { target = A; throw new Error('stuck'); } } if (runsOn !== target) runsOn = null; return { windowId: 7 }; },
    canStart: async () => null,
    startSession: async (a) => { runsOn = target; const f = files((target as Dev).claudeDir).find((x) => path.basename(x) === `${a.sessionId}.jsonl`); if (!f) throw new Error('no placed file'); await (target as Dev).svc.chatFeedPoke(); return true; },
  });
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('first question', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('h1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  let version = '';
  await W.until(async () => { const r = (await P.svc.chats()).find((x) => x.chatId === CHAT); version = r?.versions[0]?.version ?? ''; return !!r && r.hostDeviceName === 'A'; }, 'the phone lists the chat on A', 30_000);
  const proxy = P.svc.watchChat(hex.A, version);
  await W.until(() => proxy.state === 'live', `the phone watches A (state ${proxy.state})`, 30_000);
  return { A, B, P, hex, proxy, delivered, release, ran: () => runsOn?.name, start: (to: Dev) => { target = to; gating = true; const p = A.svc.moveChatTo(to.svc.status().deviceId, CHAT); return p; } };
}
/** What the phone's window shows: the call got through AND the host's handler took the message (a handler that answers "moving" is a refusal, the text stays in the box). */
const landed = (r: { state: string; result?: unknown }): boolean => r.state === 'sent' && (r.result as { status?: string } | undefined)?.status === 'accepted';
const finish = async <T,>(p: Promise<T>): Promise<T> => { let done = false; const q = p.finally(() => { done = true; }); await W.until(() => done, 'finishes', 120_000, 100); return q; };

describe('a message typed on a phone while the chat is moving', () => {
  it('sent while sends are held: refused, nothing is delivered; the second try, after the move, is delivered once, to the new holder', async () => {
    const x = await rig();
    const moving = x.start(x.B);
    await W.until(() => x.A.svc.sendHeld(CHAT) !== null, 'A holds sends for the move', 30_000, 100);
    const first = await x.proxy.sendText('typed while moving', SEND_ID);
    expect(landed(first), 'refused with the moving sentence (the phone keeps the text)').toBe(false);
    expect(JSON.stringify(first)).toMatch(/Moving this chat to B/);
    expect(x.delivered, 'nothing delivered while held').toEqual([]);
    x.release();
    expect(await finish(moving)).toMatchObject({ ok: true });
    // the phone is shown the chat where it runs now, and the person sends again with the same id
    await W.until(async () => (await x.P.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName === 'B', 'the phone learns B hosts it', 60_000, 250);
    const row = (await x.P.svc.chats()).find((r) => r.chatId === CHAT)!;
    const proxyB = x.P.svc.watchChat(x.hex.B, row.versions.find((v) => v.version === row.mainVersion)!.version);
    await W.until(() => proxyB.state === 'live', 'the phone watches B', 60_000, 100);
    expect(landed(await proxyB.sendText('typed while moving', SEND_ID))).toBe(true);
    expect(x.delivered).toEqual([{ sid: 'sB', text: 'typed while moving', sendId: SEND_ID }]);
  }, 400_000);

  it('sent just after the takeover, before the phone has heard of it: not delivered to the old holder or anywhere; the second try is delivered once, to the new holder', async () => {
    const x = await rig();
    x.release();
    expect(await finish(x.start(x.B))).toMatchObject({ ok: true });
    // no time passes: the phone still points at A
    const stale = await x.proxy.sendText('typed just after', SEND_ID);
    expect(landed(stale), 'refused, the phone keeps the text').toBe(false);
    expect(x.delivered, 'the old holder takes nothing').toEqual([]);
    await W.until(async () => (await x.P.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName === 'B', 'the phone learns B hosts it', 60_000, 250);
    const row = (await x.P.svc.chats()).find((r) => r.chatId === CHAT)!;
    const proxyB = x.P.svc.watchChat(x.hex.B, row.versions.find((v) => v.version === row.mainVersion)!.version);
    await W.until(() => proxyB.state === 'live', 'the phone watches B', 60_000, 100);
    expect(landed(await proxyB.sendText('typed just after', SEND_ID))).toBe(true);
    expect(x.delivered).toEqual([{ sid: 'sB', text: 'typed just after', sendId: SEND_ID }]);
  }, 400_000);

  it('a move that fails: the message sent while held is refused; after the failure it goes to the ORIGINAL holder, once', async () => {
    const x = await rig({ fails: true });
    const moving = x.start(x.B);
    await W.until(() => x.A.svc.sendHeld(CHAT) !== null, 'A holds sends for the move', 30_000, 100);
    expect(landed(await x.proxy.sendText('typed during the failing move', SEND_ID))).toBe(false);
    expect(x.delivered).toEqual([]);
    x.release();
    expect(await finish(moving)).toMatchObject({ ok: false });
    await W.until(() => x.A.svc.sendHeld(CHAT) === null, 'the hold is let go', 30_000, 100);
    expect((await x.A.svc.chats()).find((r) => r.chatId === CHAT)!.hostDeviceName, 'still A').toBe('A');
    expect(landed(await x.proxy.sendText('typed during the failing move', SEND_ID))).toBe(true);
    expect(x.delivered).toEqual([{ sid: 'sA', text: 'typed during the failing move', sendId: SEND_ID }]);
  }, 400_000);

  it('typed on the device whose "Continue here" loses to the other: its program never starts, and the text is kept and delivered once, to the winner', async () => {
    const x = await rig();
    const P = x.hex.P;
    // the loser's own request only goes out once the winner has the chat
    let go = (): void => {}; const bHasIt = new Promise<void>((done) => { go = done; });
    const prepare = ChatMover.prototype.prepare;
    vi.spyOn(ChatMover.prototype, 'prepare').mockImplementation(async function (this: ChatMover, target, chat, o) { const r = await prepare.call(this, target, chat, o); if (target === P) await bHasIt; return r; });
    const moving = x.start(x.B);
    const losing = x.P.svc.moveChatTo(P, CHAT);
    await W.until(() => x.A.svc.sendHeld(CHAT) !== null, 'A holds sends for the move', 30_000, 100);
    expect(landed(await x.proxy.sendText('typed while losing', SEND_ID)), 'refused, the loser keeps the text').toBe(false);
    x.release();
    expect(await finish(moving.finally(() => go()))).toMatchObject({ ok: true });
    expect(await finish(losing)).toMatchObject({ ok: false, reason: 'stale' });
    expect(x.ran()).toBe('B');
    await W.until(async () => (await x.P.svc.chats()).find((r) => r.chatId === CHAT)?.hostDeviceName === 'B', 'the loser learns B hosts it', 60_000, 250);
    const row = (await x.P.svc.chats()).find((r) => r.chatId === CHAT)!;
    const proxyB = x.P.svc.watchChat(x.hex.B, row.versions.find((v) => v.version === row.mainVersion)!.version);
    await W.until(() => proxyB.state === 'live', 'the loser watches B', 60_000, 100);
    expect(landed(await proxyB.sendText('typed while losing', SEND_ID))).toBe(true);
    expect(x.delivered).toEqual([{ sid: 'sB', text: 'typed while losing', sendId: SEND_ID }]);
  }, 400_000);
});
