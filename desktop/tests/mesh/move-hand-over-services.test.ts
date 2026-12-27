// The device a chat LEAVES, through the REAL services (two devices, in-memory relay): whoever starts the move, the losing device ends its own session cleanly and, when the OTHER device started it
// ("Continue here" pulled the chat), its tab becomes a live watch of the chat on the new device. The app's own parts (sessions, window) are stand-ins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost, bindMeshWatcher, meshHost } from '../../src/main/mesh/watch/app-bridge';
import { createPublish } from '../../src/main/publish';
import { chatsOwnId, createSessionOpens, type OpenRecord } from '../../src/main/session-opens';
import { SessionRecords } from '../../src/main/session-record';
import { openSession } from '../../src/main/session-open';
import { notifyPublish } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMeshWatcher(null); bindRemoteChats(null); bindMoveHost(null); setActiveMeshUi(null); await W?.stopAll(); });

const SESSION = '7d1e2b71-8d3a-4f5b-a610-7c2d9e1f0a55';
const CHAT = `claude-code:${SESSION}`;
const APP_SESSION = 'app-desktop-9';   // WHY not the chat's own id: for a Claude Code chat the running device's session id is NOT the chat id

async function setup() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('quince', { sessionId: SESSION, cwd: os.tmpdir() })  /* WHY a real folder: the target refuses a move whose project folder is not on it */, cc.block('c1', 'end_turn', 'text', { sessionId: SESSION })]));
  await A.svc.chatFeedPoke();
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!r && r.hostDeviceName === 'A' && r.lines === 2; }, 'B holds the whole chat', 10_000);
  // A's app: one live session of the chat; ending it is what the hand-over must do
  // WHY two flags: the app stand-in is shared by both services; `live` is A's session, `bLive` is the one B's window starts after the chat is B's
  let live = true; let bLive = false; const ended: string[] = [];
  // WHY patched: the world has no relay presence list; "is B on" is what the real relay answers
  (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
  bindMeshHost({
    sessionIdForChat: (c: string) => (c === CHAT && (live || bLive) ? APP_SESSION : null), chatIdForSession: (s: string) => (s === APP_SESSION && (live || bLive) ? CHAT : null),
    instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
  } as never);
  bindMoveHost({
    hasSession: (c) => c === CHAT && live, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    endSession: async (c) => { if (c === CHAT && live) { live = false; ended.push(c); } return { windowId: 7 }; },
    canStart: async () => null, startSession: async () => { bLive = true; return true; },
  });
  // A's window: a real RemoteChats; the Devices layer opens a chat through it
  const shown: Array<{ windowId?: number; name?: string }> = []; const proxies: Array<{ state: string }> = [];
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: (v) => A.svc.chatOfVersion(v) });
  bindRemoteChats(rc);
  bindMeshWatcher({ show: async (p, o) => { proxies.push(p); shown.push({ windowId: o?.windowId, name: o?.name }); const r = await rc.show(p, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, close: (id) => rc.close(id) });
  setActiveMeshUi(new MeshDevicesUi(A.svc));
  return { A, B, ended, shown, proxies, rc, isLive: () => live, bRuns: () => { bLive = true; } };
}

describe('the device a chat leaves, whoever started the move', () => {
  it('a device that lacks the model sends its WHOLE list: 600 models over 4 providers arrive, and the Move window gets them all', async () => {
    const { A, B } = await setup();
    const catalog = Array.from({ length: 600 }, (_, i) => ({ id: `vendor-${i % 4}/a-rather-long-model-name-${i}-instruct`, providerId: `provider-${i % 4}`, label: `Vendor ${i % 4}: A Rather Long Model Name ${i} (Instruct)` }));
    const providers = [0, 1, 2, 3].map((n) => ({ id: `provider-${n}`, label: `Vendor ${n}`, type: 'openrouter', ready: true as const }));
    bindMoveHost({ hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => ({ windowId: null }), startSession: async () => true, canStart: async () => 'model-missing', offer: async () => ({ providers, catalog: [...catalog] }) });
    // a list is offered for an assistant chat only, so B is told this one is
    const rows = B.svc.chats.bind(B.svc); B.svc.chats = async () => (await rows()).map((r) => (r.chatId === CHAT ? { ...r, runtime: 'native' as const } : r));
    const facts = await new MeshDevicesUi(A.svc).moveFacts({ chatId: CHAT, to: B.svc.status().deviceId });
    const got = (facts as { facts: { targetRefuses: string; targetModels: { providers: unknown[]; catalog: unknown[] } } }).facts;
    expect(got.targetRefuses).toBe('model-missing');
    expect(got.targetModels.providers).toHaveLength(4);
    expect(got.targetModels.catalog).toEqual(catalog);
  }, 180_000);

  it('PULL: B takes the chat ("Continue here" on B): A\'s own session ends, and A\'s tab becomes a live watch of the chat on B', async () => {
    const { A, B, ended, shown, proxies, bRuns } = await setup();
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    // WHY B's session starts only AFTER A's tab attached: B's window resumes the chat a moment after the takeover, A's hand-over opens its watch at once
    await W.until(() => ended.length === 1, 'A ended its own session', 20_000);
    await W.until(() => shown.length >= 1, 'A opened a watch of the chat on B in the same window', 30_000);
    expect(shown[0].windowId).toBe(7);
    expect(A.svc.sendHeld(CHAT), 'a move made on the other device: no question here either').toEqual({ why: 'moving', to: 'B' });
    bRuns();   // B's window resumes the chat under the id the engine gave
    // (the latest view: A's own look starts nothing on B, so an ask made before B's session was up is asked again)
    await W.until(() => proxies.at(-1)!.state === 'live', 'A\'s tab is a live watch once B runs the chat', 40_000);
    void A;
  }, 180_000);

  it('PUSH: A moves the chat to B: A\'s session ends (A\'s own window opens the watch itself, so the engine does not open a second one)', async () => {
    const { A, B, ended, shown } = await setup();
    const r = await A.svc.moveChatTo(B.svc.status().deviceId, CHAT);
    expect(r.ok).toBe(true);
    await W.until(() => ended.length === 1, 'A ended its own session', 20_000);
    await W.elapse(3_000, 500);
    expect(shown.length).toBe(0);
    // just moved: words typed into A's old tab are refused as "moving", never met with "Continue this chat here?" (which 'closed' asks)
    expect(A.svc.sendHeld(CHAT)).toEqual({ why: 'moving', to: 'B' });
    await W.elapse(31_000, 1_000);
    expect(A.svc.sendHeld(CHAT)).toEqual({ why: 'closed' });
  }, 180_000);
});

// THE LIVE SHAPE (two real paired copies, 2026-12-10): A runs the chat and B watches it; B "Continue here" resumes the SAME Claude conversation under a NEW desktop session id; A's tab becomes a watch of B.
// Rows B then writes must appear in A's tab.
describe('after B pulls the chat by resuming the same conversation under a new session id', () => {
  it('what B\'s session streams afterwards reaches A\'s watch', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('quince', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!r && r.hostDeviceName === 'A'; }, 'B lists the chat', 5_000);
    // the shared app stand-in, built like the real app: every live session pairs a desktop id with the CLAUDE conversation id it runs (sessionIdMap). A runs 'asess' first.
    const records = new SessionRecords(); records.open('asess');
    const publish = createPublish({ records, toWindows: () => undefined, toSockets: () => undefined, toMesh: (sid, seq, push) => notifyPublish(sid, seq, push) });
    const pairs = new Map<string, string>([['asess', SESSION]]);
    const hasConv = (conv: string): string | null => { for (const [d, c] of pairs) if (c === conv) return d; return null; };
    bindMeshHost({
      sessionIdForChat: (c: string) => (c.startsWith('claude-code:') ? hasConv(c.slice(12)) : null),
      chatIdForSession: (s: string) => (pairs.has(s) ? `claude-code:${pairs.get(s)}` : null), instanceOf: () => null,
      open: (sid: string) => openSession({ records, knows: () => true, page: async () => ({ events: [], hasMore: false, cursor: null } as never), native: () => null }, { sessionId: sid }, { remote: true }),
      call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
    } as never);
    // (one stand-in serves both devices: while A is the one leaving it ends 'asess', and later B ends 'bsess')
    let leaving = 'asess';
    bindMoveHost({ hasSession: (c) => c === CHAT && pairs.has(leaving), replyRunning: () => false, messageWaiting: () => false, providerOf: () => null, endSession: async () => { pairs.delete(leaving); return { windowId: 7 }; }, canStart: async () => null, startSession: async () => true });
    (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
    const proxies: Array<{ state: string; subscribe(l: { onPush?(x: { type: string; payload: unknown }): void }): () => void }> = []; const got: Array<{ type: string; payload: unknown }> = [];
    const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: (v) => A.svc.chatOfVersion(v) });
    bindRemoteChats(rc);
    bindMeshWatcher({ show: async (p, o) => { proxies.push(p as never); (p as never as typeof proxies[0]).subscribe({ onPush: (x) => got.push(x) }); const r = await rc.show(p, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, close: (id) => rc.close(id) });
    setActiveMeshUi(new MeshDevicesUi(A.svc));
    // B pulls, then B's window resumes the conversation under its new id and the session starts streaming
    records.open('bsess'); pairs.set('bsess', SESSION);
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    await B.svc.chatFeedPoke();

    await W.until(() => proxies.length >= 1, 'A opened a watch of the chat on B', 30_000);
    await W.until(() => proxies[0].state === 'live', 'A\'s watch is live', 40_000);
    for (let i = 1; i <= 3; i++) publish('bsess', 'transcript:event', { type: 'assistant-text', seq: i, text: `rambutan ${i}` });
    await W.until(() => got.length >= 3, 'B\'s new rows reach A\'s tab', 10_000);

    // THE WAY BACK (live, 2026-12-10): A's own old file no longer matches the chat B holds (Claude Code writes marker lines on a resume), so the chat comes back BESIDE it under a FRESH conversation id and A's window
    // resumes THAT id. B must still get a live watch of it, with A's new rows.
    leaving = 'bsess';
    // B's session wrote a new exchange into its own file (the real session does); A holds it before the move back
    const bFile = B.svc.placedSessionOf(CHAT) ? path.join(B.claudeDir, os.tmpdir().replace(/[^a-zA-Z0-9]/g, '-'), `${B.svc.placedSessionOf(CHAT)}.jsonl`) : path.join(B.claudeDir, os.tmpdir().replace(/[^a-zA-Z0-9]/g, '-'), `${SESSION}.jsonl`);
    fs.appendFileSync(bFile, Buffer.concat([cc.user('second question', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('c2', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
    await B.svc.chatFeedPoke();
    await W.until(async () => (await A.svc.chats()).find((x) => x.chatId === CHAT)?.lines === 5, 'A holds B\'s new exchange', 30_000);
    fs.writeFileSync(path.join(A.claudeDir, '-synthetic-project', `${SESSION}.jsonl`), Buffer.concat([cc.user('a different first line', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('c9', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
    (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [A.svc.status().deviceId];
    const rcB = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: (v) => B.svc.chatOfVersion(v) });
    bindRemoteChats(rcB);
    const closeCalls: string[] = [];
    const bProxies: Array<{ state: string; subscribe(l: { onPush?(x: { type: string; payload: unknown }): void }): () => void }> = []; const bGot: Array<{ type: string; payload: unknown }> = [];
    bindMeshWatcher({ show: async (p, o) => { bProxies.push(p as never); (p as never as typeof bProxies[0]).subscribe({ onPush: (x) => bGot.push(x) }); const r = await rcB.show(p, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, close: (id) => rcB.close(id), closeWatchesOf: (c, focus) => { if (c === CHAT) closeCalls.push(focus ?? ''); rc.closeWatchesOf(c, focus); } /* A's window: the chat runs on A again */ });
    expect(rc.owns('bsess')).toBe(true);   // A's old tab: a watch of B's session
    const uiB = new MeshDevicesUi(B.svc); setActiveMeshUi(uiB);
    const moved = await B.svc.moveChatTo(A.svc.status().deviceId, CHAT);
    expect(moved.ok).toBe(true);
    await W.until(() => !!A.svc.placedSessionOf(CHAT), 'A placed the chat beside its older file: ' + JSON.stringify(A.svc.hostStatus(CHAT)), 30_000);
    const placed = A.svc.placedSessionOf(CHAT);
    expect(placed && placed !== SESSION).toBe(true);   // (the shape under test: a fresh conversation id)
    // the id the resume runs under is not the chat's own, yet it names the same chat (carried mode and per-chat effort/Fast are looked up through it)
    expect(A.svc.chatKeyFor('claude-code', placed as string)).toBe(CHAT); expect(A.svc.chatKeyFor('claude-code', SESSION)).toBe(CHAT); expect(A.svc.chatKeyFor('claude-code', 'unrelated')).toBe('claude-code:unrelated');
    // A's window resumes the placed conversation: its desktop id pairs with the PLACED id, not the chat's
    records.open('asess2'); pairs.set('asess2', placed as string);
    // what is recorded per chat is recorded under the chat's OWN id, though the program runs the second one (session-opens.ts, as ipc-handlers.ts builds it)
    const disk = new Map<string, OpenRecord>();
    const opens = createSessionOpens((s) => chatsOwnId(pairs.get(s)!, (kind, id) => A.svc.chatKeyFor(kind, id)), { get: (c) => disk.get(c), set: (c, r) => { disk.set(c, r); }, delete: (c) => { disk.delete(c); } });
    const open = opens.instanceOf('asess2');
    expect(await opens.latest(SESSION)).toBe(open);
    expect([...disk.keys()]).toEqual([SESSION]);
    let opened: { ok: boolean; sessionId?: string; reason?: string } = { ok: false };
    for (let i = 0; i < 6 && !opened.ok; i++) { opened = await uiB.openChat(CHAT, 7); if (!opened.ok) await W.elapse(1_500, 500); }
    expect(opened).toMatchObject({ ok: true, sessionId: 'asess2' });
    await W.until(() => bProxies[0].state === 'live', 'B\'s tab is a live watch of the chat on A', 40_000);
    for (let i = 1; i <= 2; i++) publish('asess2', 'transcript:event', { type: 'assistant-text', seq: i, text: `longan ${i}` });
    await W.until(() => bGot.length >= 2, 'A\'s new rows reach B\'s tab', 10_000);
    // one chat, one tab: A's old watch tab of it is gone now that the chat runs on A
    expect(rc.owns('bsess')).toBe(false);
    expect(closeCalls).toContain('asess2');   // (the swap names the local session, so the window keeps the same chat selected)

    // LEAVES AND RETURNS A SECOND TIME with the SAME app session id (a native chat keeps its id across moves; here the stand-in reuses 'asess2'): the one-tab check must run again
    const before = closeCalls.length;
    setActiveMeshUi(new MeshDevicesUi(A.svc));
    leaving = 'asess2';
    const out = await A.svc.moveChatTo(B.svc.status().deviceId, CHAT);
    expect(out.ok).toBe(true);
    records.open('bsess2'); pairs.set('bsess2', SESSION);
    await W.until(() => !pairs.has('asess2'), 'A ended its session again', 30_000);
    setActiveMeshUi(uiB); leaving = 'bsess2';
    const back = await B.svc.moveChatTo(A.svc.status().deviceId, CHAT);
    expect(back.ok).toBe(true);
    await W.until(() => !!A.svc.placedSessionOf(CHAT), 'A has the chat placed again', 30_000);
    pairs.delete('bsess2'); pairs.set('asess2', A.svc.placedSessionOf(CHAT) as string);
    for (let i = 1; i <= 2; i++) publish('asess2', 'transcript:event', { type: 'assistant-text', seq: 10 + i, text: `again ${i}` });
    await W.until(() => closeCalls.slice(before).includes('asess2'), 'the one-tab check ran again on the second return, naming the session', 20_000);

    // THE CHAT LEAVES ONCE MORE and the person resumes the placed-beside conversation by hand on A: it must NOT pass for the chat that now runs on B (its rows would reach B's watchers as a second transcript)
    const placed2 = A.svc.placedSessionOf(CHAT) as string;
    expect(meshHost()!.chatIdForSession('asess2')).toBe(CHAT);   // while it runs here the alias holds
    setActiveMeshUi(new MeshDevicesUi(A.svc)); leaving = 'asess2';
    expect((await A.svc.moveChatTo(B.svc.status().deviceId, CHAT)).ok).toBe(true);
    await W.until(() => !pairs.has('asess2'), 'A ended its session', 30_000);
    await W.elapse(5_000);
    pairs.set('by-hand', placed2);
    expect(meshHost()!.chatIdForSession('by-hand')).toBe(`claude-code:${placed2}`);
    // a close told under a second id marks the chat itself
    await A.svc.userClosedChat(`claude-code:${placed}`, 'some-open');
    expect(await A.svc.isOpenClosed(CHAT, 'some-open')).toBe(true);
  }, 360_000);
});

// Who runs a chat is said by the computer: once it has started one, no view from elsewhere may still name another device (the footer's device chip).
it('a start the window made ends the views of that chat at once, without waiting for the session to say anything', async () => {
  const { A } = await setup();
  const closed: Array<[string, string | undefined]> = [];
  bindMeshWatcher({ show: async () => ({ ok: false, reason: 'none' }), close: () => undefined, closeWatchesOf: (chat, focus) => { closed.push([chat, focus]); } });
  await A.svc.sessionAppeared(CHAT);
  expect(closed).toContainEqual([CHAT, APP_SESSION]);
}, 120_000);
