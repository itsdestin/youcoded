// Destin: closing a chat closes it on every device, ALWAYS. A watched chat's program dies and a message from the watcher starts it again; the close may land at any point of that.
// Real services on two devices, the app's own session bookkeeping (session-opens, mesh-host-app, mesh-move-host) and a real watching window; only the program itself is a stand-in.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, nl } from './support/store/fixtures';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { bindMeshHost, bindMeshWatcher, type MeshHostApp } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { makeMeshHostApp } from '../../src/main/mesh-host-app';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { createSessionOpens } from '../../src/main/session-opens';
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
  const sessions = new Map<string, { conversation: string; hooked: boolean }>();
  const opens = createSessionOpens((s) => sessions.get(s)?.conversation ?? s);
  const gates: { preparing?: Gate; starting?: Gate } = {};
  const pass = async (g?: Gate): Promise<void> => { if (g) { g.reached = true; await g.wait; } };
  let n = 0;
  const provider = kind === 'claude-code' ? 'claude' : kind;
  const start = (conversation: string, hooked: boolean): string => { const id = kind === 'claude-code' ? `desk-${++n}` : conversation; sessions.set(id, { conversation, hooked }); return id; };
  const closedStarting = new Set<string>();   // first-start.ts: closed while still starting is not a failed start
  const destroy = async (id: string): Promise<boolean> => { closedStarting.add(sessions.get(id)?.conversation ?? id); opens.closed(id); return sessions.delete(id); };
  const hostApp = makeMeshHostApp({
    isLive: (id) => sessions.has(id), providerOf: (id) => (sessions.has(id) ? provider : undefined),
    claudeIdOf: (id) => { const s = sessions.get(id); return s?.hooked ? s.conversation : undefined; },
    claudePairs: () => new Map([...sessions].filter(([, s]) => s.hooked).map(([id, s]) => [id, s.conversation])).entries(),
    resuming: () => [...sessions].map(([id, s]) => [id, s.conversation] as const),
    runtime: () => undefined as never, destroySession: destroy, instanceOf: (id) => opens.instanceOf(id), forgetOpen: (t) => opens.forget(t), broadcast: () => {},
  });
  const app: MeshHostApp = { ...hostApp, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }) };
  const move = makeMoveHost({
    claudeSignIn: async () => 'signed-in', antigravityRefusal: async () => null,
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
    sessions, opens, gates, app, move, start, destroy,
    /** The program dies by itself: the session ends without anybody closing it. */
    die(id: string): void { opens.exited(id); sessions.delete(id); },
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
  bindMeshHost({ ...a.app, sessionIdForChat: (c: string) => (deviceNow() === 'A' ? a.app.sessionIdForChat(c) : null), chatIdForSession: (s: string) => (deviceNow() === 'A' ? a.app.chatIdForSession(s) : null), closeChat: async (c: string, i: readonly string[]) => { if (deviceNow() === 'A') await a.app.closeChat!(c, i); }, forgetOpen: (t: string) => { if (deviceNow() === 'A') a.app.forgetOpen!(t); } } as never);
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
  await on('A', async () => { await (dev.A.svc as unknown as { claimNewChat(c: string): Promise<unknown> }).claimNewChat(chat); await dev.A.svc.chatFeedPoke(); });
  let version = '';
  await W.until(async () => { const r = (await dev.B.svc.chats()).find((x) => x.chatId === chat); version = r?.versions[0]?.version ?? ''; return !!version && r!.versions[0].lines === lines.length; }, 'B lists the chat', 60_000);
  // the window on B, watching
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: () => {}, isLocalSession: () => false, defaultWindowId: () => 7, chatOfVersion: (v) => dev.B.svc.chatOfVersion(v) });
  bindRemoteChats(rc);
  bindMeshWatcher({ show: async (p, o) => { const r = await rc.show(p, o); return r.ok ? { ok: true, sessionId: r.sessionId } : r; }, close: (i) => rc.close(i), closeChat: (c, i) => rc.closeChat(c, i) });
  const watch = async (byPerson?: boolean) => {
    const proxy = dev.B.svc.watchChat(dev.A.svc.status().deviceId, version, byPerson);
    const showing = onDevice('B', () => rc.show(proxy, {})); await W.until(() => proxy.state === 'live', 'B watches live', 30_000); const shown = await showing;
    expect(shown.ok).toBe(true);
    return { proxy, tab: shown.ok ? shown.sessionId : '' };
  };
  return { dev, a, chat, id, first, rc, on, watch, version: () => version };
}

const CASES = (['claude-code', 'native', 'antigravity'] as const).flatMap((kind) => (['watcher', 'running side'] as const).flatMap((from) => (['before', 'preparing', 'starting', 'after'] as const)
  // the running side has a tab to close only once the new session exists (before that, the dead program's tab is already gone)
  .filter((when) => !(from === 'running side' && (when === 'before' || when === 'preparing'))).map((when) => ({ kind, from, when }))));

// The one gate: after a close, only the person brings the chat back.
describe('nothing but the person starts a closed chat again', () => {
  it.each(['claude-code', 'native', 'antigravity'] as const)('%s · a window looking again by itself starts nothing; the person opening it does', async (kind) => {
    const x = await setup(kind);
    const { tab } = await x.watch();
    const open = x.rc.instanceOf(tab)!; x.rc.close(tab); await x.on('B', () => x.dev.B.svc.userClosedChat(x.chat, open));
    await W.until(() => x.a.running().length === 0, 'closed on A', 60_000);
    // what a re-point, or the open that follows a move, does
    const auto = x.dev.B.svc.watchChat(x.dev.A.svc.status().deviceId, x.version(), false);
    await W.elapse(60_000, 1_000);
    expect(x.a.running(), 'no program').toEqual([]);
    expect(auto.state).not.toBe('live');
    auto.close();
    const by = await x.watch();
    await W.until(() => x.a.running().length === 1, 'the person opening it starts it', 60_000);
    expect(by.proxy.state).toBe('live');
  }, 180_000);

  // two real computers: chats moved there and back, closed on the running one, came back a second later because a request from the other's view was still on its way
  it.each(['claude-code', 'native', 'antigravity'] as const)('%s · a request already on its way when the running side closes starts nothing', async (kind) => {
    const x = await setup(kind);
    const { proxy } = await x.watch();
    const [s] = x.a.running(); const open = x.a.app.instanceOf!(s)!;
    const late = onDevice('B', () => proxy.call('session:get-meta', {})).catch(() => undefined);
    await x.a.destroy(s); await x.on('A', () => x.dev.A.svc.userClosedChat(x.chat, open));
    await W.elapse(60_000, 1_000); await late;
    expect(x.a.running()).toEqual([]);
  }, 180_000);

  // a view made by an older build says nothing about what it saw: its calls (late ones included) never start a program
  it('a request that does not say what it saw starts nothing', async () => {
    const x = await setup('native');
    const { proxy } = await x.watch();
    x.a.die(x.first); await W.elapse(5_000, 500);
    (proxy as unknown as { forgetSeen(): void }).forgetSeen();
    const call = (): Promise<unknown> => x.on('B', () => proxy.call('session:get-meta', {}));
    await call();
    await W.elapse(30_000, 1_000);
    expect(x.a.running()).toEqual([]);
  }, 180_000);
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
    const type = (): void => { message = onDevice('B', () => proxy.call('session:get-meta', {})).catch(() => undefined); };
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
