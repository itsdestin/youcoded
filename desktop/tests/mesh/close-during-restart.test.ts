// Destin: closing a chat closes it on every device, ALWAYS. A watched chat's program dies and a message from the watcher starts it again; the close may land at any point of that.
// Real services on two devices, the app's own session bookkeeping (session-opens, mesh-host-app, mesh-move-host) and a real watching window; only the program itself is a stand-in.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { AudienceFills } from '../../src/main/audience-fill';
import { ClaudeQueueRuntime } from '../../src/main/claude-queue-runtime';
import type { ConversationQueueAction } from '../../src/shared/conversation-queue-channel-types';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost, bindMeshWatcher, notifyPublish, type MeshHostApp } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { makeMeshHostApp } from '../../src/main/mesh-host-app';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { createSessionOpens, fileOpenStore, type OpenRecord } from '../../src/main/session-opens';
import { ccProjectSlug, nativeStoreSlug } from '../../src/main/slug-encoding';
import { deviceNow, onDevice, tagDevices } from './random-moves-sim';
import { serviceWorld, type SDev } from './service-world';

type Kind = 'claude-code' | 'native' | 'antigravity';
/** Where in a restart the close lands: before the message that restarts it; while the start is being prepared (no session yet); when the session exists but its program has not reported in; just after. */
type When = 'before' | 'preparing' | 'starting' | 'after';
type From = 'watcher' | 'running side';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMeshHost(null); bindMoveHost(null); bindMeshWatcher(null); bindRemoteChats(null); await W?.stopAll(); });

interface Gate { wait: Promise<void>; open(): void; reached: boolean }
const gate = (): Gate => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open, reached: false }; };

/** The app on A: sessions by id; a Claude Code session has its own id and learns its chat's only when the program reports in. */
function appOnA(dir: string, kind: Kind) {
  const sessions = new Map<string, { conversation: string; hooked: boolean; startedAt: number }>();
  /** The real queue over a stand-in for the helper inside Claude Code; absent = every call is accepted at once. */
  const helper: { queue?: ClaudeQueueRuntime } = {};
  const disk = new Map<string, OpenRecord>();   // the record session-opens keeps: it outlives the app
  const makeOpens = () => createSessionOpens((s) => sessions.get(s)?.conversation ?? s, { get: (c) => disk.get(c), set: (c, o) => { disk.set(c, o); }, delete: (c) => { disk.delete(c); } });
  let opens = makeOpens();
  const gates: { preparing?: Gate; starting?: Gate } = {};
  const refuse = { signedOut: false };
  const pass = async (g?: Gate): Promise<void> => { if (g) { g.reached = true; await g.wait; } };
  let n = 0;
  const provider = kind === 'claude-code' ? 'claude' : kind;
  const start = (conversation: string, hooked: boolean): string => { const id = kind === 'claude-code' ? `desk-${++n}` : conversation; sessions.set(id, { conversation, hooked, startedAt: Date.now() }); opens.instanceOf(id); return id; };
  const closedStarting = new Set<string>();   // first-start.ts: closed while still starting is not a failed start
  const destroy = async (id: string): Promise<boolean> => { closedStarting.add(sessions.get(id)?.conversation ?? id); opens.ended(id); return sessions.delete(id); };
  const hostApp = makeMeshHostApp({
    isLive: (id) => sessions.has(id), startedAt: (id) => sessions.get(id)?.startedAt, providerOf: (id) => (sessions.has(id) ? provider : undefined),
    claudeIdOf: (id) => { const s = sessions.get(id); return s?.hooked ? s.conversation : undefined; },
    claudePairs: () => new Map([...sessions].filter(([, s]) => s.hooked).map(([id, s]) => [id, s.conversation])).entries(),
    resuming: () => [...sessions].map(([id, s]) => [id, s.conversation] as const),
    runtime: () => undefined as never, destroySession: destroy, instanceOf: (id) => opens.instanceOf(id), noteSaid: (id, by) => opens.said(id, by), saidOf: (id) => opens.saidIn(id), usedSince: (c, o, n, by) => opens.usedSince(c, o, n, by), latestOpen: (c) => opens.latest(c), restarting: (c, on) => opens.restarting(c, on), forgetOpen: (c) => opens.forget(c), broadcast: () => {},
  });
  const app: MeshHostApp = { ...hostApp, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async (peer, channel, payload) => { if (helper.queue && channel === 'session:queue-action') { const p = payload as { sessionId: string; action: ConversationQueueAction }; return helper.queue.action(p.sessionId, p.action); } if (channel === 'native:send') hostApp.noteSaid!(current(), peer.deviceId); return { status: 'accepted' }; } };
  const current = (): string => [...sessions.keys()][0];
  const move = makeMoveHost({
    claudeSignIn: async () => (refuse.signedOut ? 'signed-out' : 'signed-in'), antigravityRefusal: async () => null,
    modelsFor: async () => ({ provider: kind === 'claude-code' ? 'claude' : kind, claudeAliases: ['sonnet'], providerLabels: {}, binding: null, native: [{ providerId: 'p', modelId: 'm-1', label: 'One' }] }),
    deviceModes: async () => ({ effort: 'medium', fast: false }), sessionFacts: async () => ({ cwd: dir, model: null, effort: null, fast: false }),
    busy: () => ({ reply: false, waiting: false }), modeOf: () => 'normal', holdWaiting: async () => undefined, keepModes: async () => undefined, ownerOf: () => null,
    providerOf: () => (kind === 'native' ? 'p' : null), destroySession: destroy, talkOnlyDir: async () => dir, isLive: (id: string) => sessions.has(id),
    cameUp: async (c: string) => (closedStarting.delete(c) ? 'closed' : true),
    createSession: async (o: { resumeSessionId?: string }) => {
      closedStarting.delete(o.resumeSessionId!);
      await pass(gates.preparing);
      const id = start(o.resumeSessionId!, false);
      await pass(gates.starting);
      const s = sessions.get(id); if (s) s.hooked = true;
      return { id };
    },
  } as unknown as MoveHostDeps);
  return {
    sessions, gates, refuse, helper, app, move, start, destroy,
    /** The person on A types a message there. */
    say(): void { hostApp.noteSaid!(current(), 'here'); },
    /** The app is quit and started again: no session is left, the record on disk is. */
    restart(): void { sessions.clear(); opens = makeOpens(); },
    /** The program dies by itself: the session ends without anybody closing it. */
    die(id: string): void { opens.ended(id); sessions.delete(id); },
    running: () => [...sessions.keys()],
  };
}

async function setup(kind: Kind) {
  tagDevices();
  W = serviceWorld(['A', 'B']);
  const dev: Record<string, SDev> = {};
  for (const d of ['A', 'B']) dev[d] = await onDevice(d, () => W.boot(d, { chatInUse: () => false, projectIsHere: async () => true }));
  const on = async <T>(d: string, p: () => Promise<T>): Promise<T> => {
    let done = false; const q = onDevice(d, p).finally(() => { done = true; });
    for (let i = 0; i < 600 && !done; i++) await W.elapse(1_000, 250);
    expect(done, 'the call answered').toBe(true);
    return q;
  };
  const id = randomUUID(); const chat = `${kind}:${id}`;
  const folder = path.join(dev.A.dir, 'p'); fs.mkdirSync(folder, { recursive: true });
  const a = appOnA(folder, kind);
  bindMeshHost({ ...a.app, sessionIdForChat: (c: string) => (deviceNow() === 'A' ? a.app.sessionIdForChat(c) : null), chatIdForSession: (s: string) => (deviceNow() === 'A' ? a.app.chatIdForSession(s) : null), closeChat: async (c: string, i: readonly string[]) => { if (deviceNow() === 'A') await a.app.closeChat!(c, i); }, latestOpen: async (c: string) => (deviceNow() === 'A' ? a.app.latestOpen!(c) : null), usedSince: async (c: string, o: string, n: number, by: string) => deviceNow() === 'A' && a.app.usedSince!(c, o, n, by), saidOf: (s: string) => a.app.saidOf!(s), noteSaid: (s: string, by: string) => a.app.noteSaid!(s, by), restarting: (c: string, on: boolean) => { if (deviceNow() === 'A') a.app.restarting!(c, on); }, forgetOpen: (c: string) => { if (deviceNow() === 'A') a.app.forgetOpen!(c); } } as never);
  bindMoveHost(a.move);
  await onDevice('A', () => dev.A.svc.createSet()); await W.pair('A', 'B');
  await W.until(() => ['A', 'B'].every((d) => dev[d].svc.status().rosterCount >= 3), 'both know both', 60_000);
  const root = kind === 'claude-code' ? dev.A.claudeDir : kind === 'native' ? dev.A.nativeDir : (dev.A as unknown as { agyDir: string }).agyDir;
  const dirOf = path.join(root, (kind === 'claude-code' ? ccProjectSlug : nativeStoreSlug)(folder)); fs.mkdirSync(dirOf, { recursive: true });
  const header = nl({ v: 1, sessionId: id, cwd: folder, createdAt: 1, harnessId: 'assistant', ...(kind === 'native' ? { binding: { providerId: 'p', modelId: 'm-1' } } : {}) });
  const lines = kind === 'claude-code' ? [cc.user('words', { sessionId: id, cwd: folder }), nl({ type: 'assistant', uuid: randomUUID(), sessionId: id, cwd: folder, message: { id: `m-${id}`, model: 'claude-sonnet-9', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } }), cc.turnDuration()]
    : [header, nl({ type: 'user-message', sessionId: id, uuid: randomUUID(), timestamp: 1, data: { text: 'words' } }), nl({ type: 'turn-complete', sessionId: id, uuid: randomUUID(), timestamp: 2, data: { model: 'm-1' } })];
  fs.writeFileSync(path.join(dirOf, `${id}.jsonl`), Buffer.concat(lines));
  const first = a.start(id, true);
  await on('A', async () => { await (dev.A.svc.chatOwner as unknown as { claimNewChat(c: string): Promise<unknown> }).claimNewChat(chat); await dev.A.svc.chatFeedPoke(); });
  let version = '';
  await W.until(async () => { const r = (await dev.B.svc.chats()).find((x) => x.chatId === chat); version = r?.versions[0]?.version ?? ''; return !!version && r!.versions[0].lines === lines.length; }, 'B lists the chat', 60_000);
  // the window on B, watching
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => {}, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: (v) => dev.B.svc.chatOfVersion(v) });
  bindRemoteChats(rc);
  bindMeshWatcher({ show: async (p, o) => { const r = await rc.show(p, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, close: (i) => rc.close(i) });
  const watch = async (byPerson?: boolean) => {
    const proxy = dev.B.svc.watchChat(dev.A.svc.status().deviceId, version, byPerson);
    const showing = onDevice('B', () => rc.show(proxy, {})); await W.until(() => proxy.state === 'live', 'B watches live', 30_000); const shown = await showing;
    expect(shown.ok).toBe(true);
    return { proxy, tab: shown.ok ? shown.sessionId : '' };
  };
  let seq = 0;
  /** A numbered event of the running chat reaches whoever watches it (its reply streaming). */
  const hear = async (): Promise<void> => { await onDevice('A', async () => { notifyPublish(a.running()[0], ++seq, { type: 'transcript:event', payload: { type: 'assistant-text', seq } }); }); };
  /** The app on A is quit and started again: its sessions are gone, its mesh service is a new one over the same folder. */
  const restartA = async (): Promise<void> => {
    a.restart();
    await on('A', () => W.stop('A'));
    dev.A = await onDevice('A', () => W.boot('A', { chatInUse: () => false, projectIsHere: async () => true }));
    await W.elapse(30_000, 1_000);
  };
  return { dev, a, chat, id, first, rc, on, watch, hear, restartA, version: () => version };
}

const CASES = (['claude-code', 'native', 'antigravity'] as const).flatMap((kind) => (['watcher', 'running side'] as const).flatMap((from) => (['before', 'preparing', 'starting', 'after'] as const)
  // the running side has a tab to close only once the new session exists (before that, the dead program's tab is already gone)
  .filter((when) => !(from === 'running side' && (when === 'before' || when === 'preparing'))).map((when) => ({ kind, from, when }))));

// ONE RULE, every order of things. A runs the chat, B watches it (its view shows the first open). `runs`: a program is up on A afterwards. `tab`: B still has a tab of the chat.
type Do = 'A sends' | 'B closes as A sends' | 'B sees A reply' | 'crash' | 'restart A' | 'resume on A' | 'close on A' | 'close on B' | 'B sleeps' | 'B wakes' | 'B sends' | 'B opens from the list' | 'B looks by itself' | 'B checks a queued line';
const TABLE: Array<[string, Do[], { runs: boolean; tab: boolean }]> = [
  ['a crash nobody closed keeps the tab and starts nothing', ['crash'], { runs: false, tab: true }],
  ['…and a view that slept through it starts nothing', ['B sleeps', 'crash', 'B wakes'], { runs: false, tab: true }],
  ['…nor after the app on A was restarted', ['B sleeps', 'restart A', 'B wakes'], { runs: false, tab: true }],
  ['…and the next message starts it', ['crash', 'B sends'], { runs: true, tab: true }],
  ['…also after the app on A was restarted', ['restart A', 'B sends'], { runs: true, tab: true }],
  ['…also by a view that slept through the crash and asked again', ['B sleeps', 'crash', 'B wakes', 'B sends'], { runs: true, tab: true }],
  ['…also by a view that slept after the crash', ['crash', 'B sleeps', 'B wakes', 'B sends'], { runs: true, tab: true }],
  ['…also by a view that slept through a restart of the app', ['B sleeps', 'restart A', 'B wakes', 'B sends'], { runs: true, tab: true }],
  // a chat somebody is using never disappears by itself: a close made without knowing of their message ends nothing
  ['closed on B while out of reach, used on A meanwhile: A keeps it, B\'s tab stays closed', ['B sleeps', 'close on B', 'A sends', 'B wakes'], { runs: true, tab: false }],
  ['…used on A before B\'s close was pressed, unseen by B', ['B sleeps', 'A sends', 'close on B', 'B wakes'], { runs: true, tab: false }],
  ['…used after a crash and a restart there', ['B sleeps', 'close on B', 'crash', 'resume on A', 'A sends', 'B wakes'], { runs: true, tab: false }],
  ['…used after the app on A restarted and a message there started it', ['B sleeps', 'close on B', 'restart A', 'resume on A', 'A sends', 'B wakes'], { runs: true, tab: false }],
  ['a message typed on A just as B closes wins', ['B closes as A sends'], { runs: true, tab: false }],
  ['what B saw before closing does not hold it open', ['A sends', 'B sees A reply', 'close on B'], { runs: false, tab: false }],
  ['B\'s own message never holds it open', ['B sends', 'close on B'], { runs: false, tab: false }],
  ['closed on A while B slept, then used again after a reopen: B\'s view follows the chat the running computer now has open', ['B sleeps', 'close on A', 'resume on A', 'A sends', 'B wakes'], { runs: true, tab: true }],
  ['closed on A: the tab goes and nothing starts', ['close on A', 'B sends'], { runs: false, tab: false }],
  ['closed on A while B slept: the message typed on waking starts nothing', ['B sleeps', 'close on A', 'B wakes', 'B sends'], { runs: false, tab: false }],
  ['closed on B: A ends it', ['close on B'], { runs: false, tab: false }],
  ['closed on B while asleep: A ends it when B is back', ['B sleeps', 'close on B', 'B wakes'], { runs: false, tab: false }],
  ['closed, then opened by a person from the list', ['close on A', 'B opens from the list'], { runs: true, tab: true }],
  ['closed on B, then opened again on A', ['close on B', 'resume on A'], { runs: true, tab: false }],
  // only a person's send starts a program: not asking about a line already sent, and not coming back into reach
  ['asking after a queued line starts nothing', ['crash', 'B checks a queued line'], { runs: false, tab: true }],
  ['…also after a restart, by a view that slept and woke', ['B sleeps', 'restart A', 'B wakes', 'B checks a queued line'], { runs: false, tab: true }],
  ['closed, then a view looking by itself', ['close on A', 'B looks by itself'], { runs: false, tab: false }],
  ['(review a) restarted and reopened on A while B slept, then closed: B waking starts nothing', ['B sleeps', 'restart A', 'resume on A', 'close on A', 'B wakes'], { runs: false, tab: false }],
  ['(review a) the same after a crash, and B sends on waking', ['B sleeps', 'crash', 'resume on A', 'close on A', 'B wakes', 'B sends'], { runs: false, tab: false }],
  ['a view that slept through a reopen follows the newer open', ['B sleeps', 'crash', 'resume on A', 'B wakes'], { runs: true, tab: true }],
  ['(review c) a late close of the dead program never ends the chat opened since', ['B sleeps', 'crash', 'close on B', 'resume on A', 'B wakes'], { runs: true, tab: false }],
  ['a close already reopened from ends nothing: the view follows', ['B sleeps', 'close on A', 'resume on A', 'B wakes'], { runs: true, tab: true }],
  ['restarted by a message, then closed on A', ['crash', 'B sends', 'close on A'], { runs: false, tab: false }],
  ['restarted by a message, then closed on B', ['crash', 'B sends', 'close on B'], { runs: false, tab: false }],
  ['the dead program closed from B, then a person opens it from B again', ['crash', 'close on B', 'B opens from the list'], { runs: true, tab: true }],
  ['a message typed while B is out of reach starts nothing later by itself', ['crash', 'B sleeps', 'B sends', 'B wakes'], { runs: false, tab: true }],
];

// the record on disk: what was opened before a restart is still the latest after it
it('the latest open of a chat is kept across a restart of the app', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opens-'));
  const file = (): string => path.join(dir, 'mesh-opens.json');
  const failed: unknown[] = [];
  const one = createSessionOpens((s) => s, fileOpenStore(file, (e) => failed.push(e)));
  const open = one.instanceOf('chat-1'); one.instanceOf('chat-2'); one.forget('chat-2');
  await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ 'chat-1': { open, said: 0, by: {}, act: expect.any(Number) } }));
  const two = createSessionOpens((s) => s, fileOpenStore(file, (e) => failed.push(e)));
  expect(await two.latest('chat-1')).toBe(open);
  two.restarting('chat-1', true); expect(two.instanceOf('chat-1')).toBe(open);   // a restart by a message
  two.ended('chat-1'); two.restarting('chat-1', false); expect(two.instanceOf('chat-1')).not.toBe(open);   // a person's opening
  expect(failed).toEqual([]);
  fs.rmSync(dir, { recursive: true, force: true });
});

it('a damaged record counts as not closed, is replaced, and a new session\'s temporary name leaves nothing behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opens-'));
  const file = (): string => path.join(dir, 'mesh-opens.json');
  fs.writeFileSync(file(), '{ half a');
  const failed: unknown[] = []; let conversation = 'desk-1';
  const opens = createSessionOpens(() => conversation, fileOpenStore(file, (e) => failed.push(e)));
  expect(await opens.latest('chat-1')).toBeUndefined();   // unknown: nothing is closed, and nothing starts by itself on it
  expect(failed.length).toBe(1);
  const open = opens.instanceOf('desk-1'); opens.said('desk-1', 'here');
  conversation = 'chat-1'; expect(opens.instanceOf('desk-1')).toBe(open);
  opens.ended('desk-1'); expect(opens.nameOf('desk-1')).toBe('chat-1');   // the window is told it with the end of the tab
  await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ 'chat-1': { open, said: 1, by: { here: 1 }, act: expect.any(Number) } }));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('open, close, crash, restart, sleep: one rule', () => {
  describe.each(['claude-code', 'native', 'antigravity'] as const)('%s', (kind) => {
    it.each(TABLE)('%s', async (_name, steps, want) => {
      const x = await setup(kind);
      let view = await x.watch();
      const carrier = x.dev.B.carrier;
      const settle = () => W.elapse(30_000, 1_000);
      for (const step of steps) {
        const up = x.a.running()[0];
        if (step === 'crash') x.a.die(up);
        else if (step === 'restart A') await x.restartA();
        else if (step === 'resume on A') x.a.start(x.id, true);
        else if (step === 'close on A') { const open = x.a.app.instanceOf!(up)!; await x.a.destroy(up); await x.on('A', () => x.dev.A.svc.userClosedChat(x.chat, open)); }
        else if (step === 'A sends') { if (x.a.running().length) x.a.say(); }
        else if (step === 'B sees A reply') await x.hear();
        // (ipc/session.ts closeSession on a watched tab)
        else if (step === 'close on B' || step === 'B closes as A sends') {
          const open = x.rc.instanceOf(view.tab)!; const said = x.rc.saidOf(view.tab); x.rc.close(view.tab);
          if (step === 'B closes as A sends') x.a.say();
          await onDevice('B', () => x.dev.B.svc.userClosedChat(x.chat, open, said));
        }
        else if (step === 'B sleeps') carrier.setOnline(false);
        else if (step === 'B wakes') carrier.setOnline(true);
        else if (step === 'B sends') { if (x.rc.owns(view.tab)) // (what a Claude Code chat's send asks FIRST is who the queue is: submit-outgoing.ts)
          void onDevice('B', () => (kind === 'claude-code' ? view.proxy.queueAction({ kind: 'identity' }) : view.proxy.nativeSend('again', [], randomUUID()))).catch(() => undefined); }
        else if (step === 'B opens from the list') view = await x.watch();
        else if (step === 'B checks a queued line') { if (x.rc.owns(view.tab)) void onDevice('B', () => view.proxy.queueAction({ kind: 'lookup', queueId: 'q', sendId: randomUUID() })).catch(() => undefined); }
        else { const auto = x.dev.B.svc.watchChat(x.dev.A.svc.status().deviceId, x.version(), false); await settle(); expect(auto.state).not.toBe('live'); auto.close(); }
        await settle();
      }
      await settle();
      expect({ runs: x.a.running().length > 0, tab: x.rc.owns(view.tab) }).toEqual(want);
    }, 180_000);
  });

});

describe('a chat closed around a restart of its program is closed everywhere', () => {
  it.each(CASES)('$kind · closed from the $from · $when the restart', async ({ kind, from, when }: { kind: Kind; from: From; when: When }) => {
    const x = await setup(kind);
    const { proxy, tab } = await x.watch();
    x.a.die(x.first);
    await W.elapse(5_000, 500);
    // what the person can press: the watcher's tab X (ipc/session.ts closeSession: close the watch, tell the others), or the running side's own tab X
    const close = async (): Promise<void> => {
      if (from === 'watcher') {
        const open = x.rc.instanceOf(tab); expect(open, 'the watcher knows which open it shows').toBeTruthy();
        x.rc.close(tab); await x.on('B', () => x.dev.B.svc.userClosedChat(x.chat, open!));
      } else {
        const [s] = x.a.running(); const open = x.a.app.instanceOf!(s)!;
        await x.a.destroy(s); await x.on('A', () => x.dev.A.svc.userClosedChat(x.chat, open));
      }
    };
    let message: Promise<unknown> = Promise.resolve();
    // anything the watcher's window asks of the chat starts the program again (the running device's own on-demand start)
    const type = (): void => { message = onDevice('B', () => proxy.nativeSend('again', [], randomUUID())).catch(() => undefined); };
    if (when === 'before') { await close(); type(); }
    else if (when === 'after') { type(); await W.until(() => x.a.running().length === 1, 'started again', 60_000); await W.elapse(10_000, 500); await close(); }
    else {
      const g = (x.a.gates[when] = gate()); type();
      await W.until(() => g.reached, `the start is ${when}`, 60_000);
      await close(); await W.elapse(5_000, 500); g.open();
    }
    await W.elapse(60_000, 1_000); await message;
    expect(x.a.running(), 'no program left').toEqual([]);
    expect(x.rc.owns(tab), 'no tab left on the watcher').toBe(false);
    // and closing is not forever: opening it again starts it
    const again = await x.watch();
    await W.until(() => x.a.running().length === 1, 'a new opening starts it', 60_000);
    await W.elapse(30_000, 1_000);
    expect(x.a.running(), 'and it stays').toHaveLength(1);
    expect(again.proxy.state).toBe('live');
  }, 180_000);
});

// A message that goes unanswered must be explainable from the running computer's log alone.
describe('a start that is refused', () => {
  it('says why in the running computer\'s log, from the ask to the refusal', async () => {
    const x = await setup('claude-code');
    const view = await x.watch();
    await x.restartA();
    x.a.refuse.signedOut = true;
    await onDevice('B', () => view.proxy.sendText('again', randomUUID())).catch(() => undefined);
    await W.elapse(30_000, 1_000);
    const onA = W.logs.filter((l) => l.startsWith('A '));
    for (const line of [/watch-ask .*"act":"message"/, /start-refused .*signed-out/, /watch-refused/]) expect(onA.some((l) => line.test(l)), String(line)).toBe(true);
  }, 180_000);
});

// A cold Claude Code start with a big chat takes longer than any wait made up in advance.
describe('a start that takes 25 seconds', () => {
  it('keeps the send waiting and lets it through once the program is up', async () => {
    const x = await setup('claude-code');
    const view = await x.watch();
    await x.restartA();
    const held = gate(); x.a.gates.preparing = held;
    let answer: unknown;
    void onDevice('B', () => view.proxy.queueAction({ kind: 'identity' })).then((r) => { answer = r; });
    await W.until(() => held.reached, 'the start is under way', 30_000);
    await W.elapse(25_000, 1_000);
    expect(answer, 'still waiting, not refused').toBeUndefined();
    expect(view.proxy.state).toBe('connecting');
    expect(view.proxy.starting).toBe(true);
    held.open();
    await W.until(() => answer !== undefined, 'the send goes on', 30_000);
    expect(answer).toMatchObject({ state: 'sent' });
    expect(x.a.running()).toHaveLength(1);
  }, 180_000);
});

// The order and states of a real Claude Code start (live run, two computers): the session and its transcript are there within a second, the helper that takes messages says hello later, and names the conversation after that.
describe('a program that is up but cannot take a line yet', () => {
  it('keeps the send waiting through every "not yet", and queues it once', async () => {
    const x = await setup('claude-code');
    const view = await x.watch();
    await x.restartA();
    let up = false;
    const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: () => {}, setQueueInitializer: () => {}, isReady: () => up, executeQueueClear: async () => ({ status: 'unavailable' }) });
    const manager = { getSession: (s: string) => (x.a.sessions.has(s) ? { id: s, cwd: x.dev.A.dir, provider: 'claude' } : undefined), sendInput: () => true, queueWorkerCommand: async () => ({ status: 'owned' }) };
    const queue = (x.a.helper.queue = new ClaudeQueueRuntime({ userDataRoot: () => path.join(x.dev.A.dir, 'queue'), bridge: bridge as never, manager: manager as never, inputSafe: () => false, working: () => false, publish: () => {}, noteSend: () => {} }));
    let answer: { state: string; result?: unknown } | undefined;
    void onDevice('B', () => view.proxy.queueAction({ kind: 'identity' })).then((r) => { answer = r as never; });
    await W.until(() => x.a.running().length === 1, 'the program is started', 30_000);
    const session = x.a.running()[0];
    await W.elapse(20_000, 1_000);
    expect(answer, 'no helper yet: still waiting').toBeUndefined();
    expect(view.proxy.starting).toBe(true);
    up = true; bridge.emit('native-ready', session, 'inc');
    await W.elapse(20_000, 1_000);
    expect(answer, 'conversation not named yet: still waiting').toBeUndefined();
    bridge.emit('state', session, { claudeSessionId: x.id, turnId: null });
    // (the queue links on real disk and real time)
    for (let i = 0; i < 600 && answer === undefined; i++) await W.elapse(1_000, 250);
    expect(answer).toMatchObject({ state: 'sent', result: { status: 'identity' } });
    const { identity } = answer!.result as { identity: { queueId: string; sendEpoch: string } };
    const payload = { sendEpoch: identity.sendEpoch, sendId: 's-1', originalText: 'again', displayContent: 'again', attachments: [] };
    const sent = await x.on('B', () => view.proxy.queueAction({ kind: 'enqueue', queueId: identity.queueId, payload }));
    expect(sent).toMatchObject({ state: 'sent', result: { status: 'queued' } });
    expect(x.a.running()).toEqual([session]);
    await queue.close();
  }, 180_000);
});

describe('a message held for a computer whose answers are late', () => {
  it('is refused, and starts nothing, when the chat was closed there meanwhile', async () => {
    const x = await setup('claude-code');
    const view = await x.watch();
    x.dev.A.carrier.passFilter = () => 'drop';   // nothing from A reaches B for a while
    await W.elapse(20_000, 1_000);
    expect(view.proxy.state).toBe('connecting');   // (on, only unheard: loading, not offline)
    let answer: { state: string; reason?: string } | undefined;
    void onDevice('B', () => view.proxy.queueAction({ kind: 'identity' })).then((r) => { answer = r as never; });
    await W.elapse(2_000, 500);
    const up = x.a.running()[0]; const open = x.a.app.instanceOf!(up)!; await x.a.destroy(up);
    await x.on('A', () => x.dev.A.svc.userClosedChat(x.chat, open));
    x.dev.A.carrier.passFilter = null;
    await onDevice('B', async () => view.proxy.ask());
    for (let i = 0; i < 120 && answer === undefined; i++) await W.elapse(1_000, 250);
    expect(answer?.state).toBe('not-sent');
    expect(x.a.running()).toEqual([]);
  }, 180_000);
});

describe('a person\'s act lasts only as long as the screen shows it under way', () => {
  /** B clicks while A cannot be reached; returns once B's view has said so. */
  async function clickOutOfReach(x: Awaited<ReturnType<typeof setup>>) {
    x.dev.B.carrier.setOnline(false); await W.elapse(30_000, 1_000);
    const proxy = x.dev.B.svc.watchChat(x.dev.A.svc.status().deviceId, x.version(), true);
    await W.elapse(30_000, 1_000);
    expect(proxy.state).toBe('host-offline');
    return proxy;
  }

  it('a chat opened while out of reach and then closed on A stays closed when A is back', async () => {
    const x = await setup('claude-code');
    await x.watch();
    await clickOutOfReach(x);
    const up = x.a.running()[0]; const open = x.a.app.instanceOf!(up)!; await x.a.destroy(up);
    await x.on('A', () => x.dev.A.svc.userClosedChat(x.chat, open));
    await W.elapse(600_000, 5_000);
    x.dev.B.carrier.setOnline(true); await W.elapse(60_000, 1_000);
    expect(x.a.running()).toEqual([]);
  }, 300_000);

  it('a click that ran out starts nothing when A is back, and a new press does', async () => {
    const x = await setup('claude-code');
    await x.watch();
    await x.restartA();
    await clickOutOfReach(x);
    x.dev.B.carrier.setOnline(true); await W.elapse(60_000, 1_000);
    expect(x.a.running()).toEqual([]);
    x.dev.B.svc.watchChat(x.dev.A.svc.status().deviceId, x.version(), true);
    await W.until(() => x.a.running().length === 1, 'the new press starts it', 60_000);
  }, 300_000);

  it('a start that failed while B could not hear of it is not tried again when A is restarted', async () => {
    const x = await setup('claude-code');
    await x.watch();
    await x.restartA();
    let fail!: (e: Error) => void;
    const hung: Gate = (x.a.gates.preparing = { wait: new Promise<void>((_, no) => { fail = no; }), open: () => {}, reached: false });
    const proxy = x.dev.B.svc.watchChat(x.dev.A.svc.status().deviceId, x.version(), true);
    await W.until(() => hung.reached, 'A is starting it', 60_000);
    x.dev.B.carrier.setOnline(false); await W.elapse(30_000, 1_000);
    expect(proxy.state).toBe('host-offline');
    x.a.gates.preparing = undefined; fail(new Error('the program did not start'));
    await x.restartA();
    x.dev.B.carrier.setOnline(true); await W.elapse(60_000, 1_000);
    expect(x.a.running()).toEqual([]);
  }, 300_000);
});
