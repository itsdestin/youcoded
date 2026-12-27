// @vitest-environment jsdom
// A chat on screen that starts running on another device, on a computer's window and on the phone app (paired to a
// computer, or running its own backend). Real pieces: the watched-chat list, the phone server's frames, the phone's
// own window shim and the App drawing them. Stood in: the other device's answer, and the events ipc-handlers.ts fires.
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { EventEmitter } from 'events';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});

import { lastVisible } from './helpers/busy-app-probes';
import { mountBusyApp, fireBridge, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';
import { setConnectionMode } from '../src/renderer/platform';
import { getWatchState } from '../src/renderer/state/watch-state';
import { bindSessionOps } from '../src/main/ipc/session';
import { findChannel } from '../src/main/ipc/channel-table';
import { RemoteServer } from '../src/main/remote-server';
import { WindowRegistry } from '../src/main/window-registry';
import { SessionRecords } from '../src/main/session-record';
import { AudienceFills } from '../src/main/audience-fill';
import { RemoteChats, bindRemoteChats, PHONE_VIEW, phoneMessages } from '../src/main/mesh-remote-chats';

const CHAT = 'mesh-chat-1';
const WINDOW = 7;
type Screen = 'computer' | 'paired phone' | 'own backend';
let app: BusyApp;
let server: any; let chats: RemoteChats; let fills: AudienceFills;
/** The phone's end of the connection (the real shim's socket). */
let phone: PhoneSocket;
let shim: any;
/** Set once the chat runs on this computer: what it then answers for it. */
let here: string[] | null = null;
const destroys: unknown[][] = [];
let refill: ((id: string) => void) | null = null;
/** The computer's end of the same connection. */
let hostSide: any;
const offs: Array<[string, unknown]> = [];

class PhoneSocket {
  static OPEN = 1; static CONNECTING = 0;
  readyState = 0;
  onopen: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null; onerror: (() => void) | null = null;
  constructor() { phone = this; }
  send(raw: string) { if (hostSide && JSON.parse(raw).type === 'session:open') void server.handleMessage(hostSide.client, raw); }
  close() {}
}
const deliver = (raw: string) => phone.onmessage?.({ data: raw });

beforeAll(async () => {
  vi.stubGlobal('WebSocket', PhoneSocket);
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } });
  shim = await import('../src/renderer/remote-shim');
  shim.installShim();
  const connected = shim.connect('pw', false);
  phone.readyState = 1; phone.onopen?.();
  deliver(JSON.stringify({ type: 'auth:ok', deviceId: 'd', secret: 's', platform: 'desktop' }));
  await connected;
  shim = (window as any).claude;
});
afterAll(() => vi.unstubAllGlobals());

/** The other device running the chat: one fill holding its messages. */
function otherDevice(hostSessionId: string, said: string[]) {
  const events = said.map((text, i) => ({ type: 'user-message', sessionId: hostSessionId, uuid: `m${i}`, timestamp: 100 + i, data: { text } }));
  const reply = { ok: true, epoch: 'there', headSeq: 0, resume: 'page', before: [], after: [], facts: { working: false, attention: 'ok' }, page: { events, cursor: null, hasMore: false }, hostSessionId };
  let sink: any = null; let filled = false; // like the real watch: the fill is handed out once, not to a later subscriber
  return {
    version: 'v-there', hostDevice: 'DESKTOP', state: 'live', close: () => {},
    queueAction: async (a: any) => ({ state: 'sent', callId: 'c', result: a.kind === 'identity' ? { status: 'identity', identity: { queueId: 'q', sendEpoch: 'e' } } : { status: 'queued', identity: { queueId: 'q', sendEpoch: 'e' }, itemId: 'i', sendId: a.payload?.sendId } }),
    nativeSend: async () => ({ state: 'sent', callId: 'c', result: { status: 'sent' } }),
    /** The chat starts again on its device under another session id (its program died and was started again), with `lines` on record. */
    restart(id: string, lines: Array<[type: string, text: string]>) {
      const page = { events: lines.map(([type, text], i) => ({ type, sessionId: id, uuid: `r${i}`, timestamp: Date.now() + i, data: { text } })), cursor: null, hasMore: false };
      sink?.onOpen({ ...reply, epoch: 'again', page, hostSessionId: id });
      sink?.onPush({ type: 'transcript:event', payload: { type: 'assistant-text', sessionId: id, uuid: 'after', timestamp: Date.now() + 99, data: { text: 'AFTER THE RESTART words' } } });
    },
    subscribe(s: any) { sink = s; if (!filled) { filled = true; queueMicrotask(() => s.onOpen?.(reply)); } return () => { sink = null; }; },
    say(text: string) { sink?.onPush({ type: 'transcript:event', payload: { type: 'user-message', sessionId: hostSessionId, uuid: text, timestamp: 500, data: { text } } }); },
  };
}

function computer(screen: Screen) {
  const own = screen === 'own backend';
  const registry = new WindowRegistry();
  fills = new AudienceFills();
  server = new RemoteServer(
    Object.assign(new EventEmitter(), { getAllSessions: () => [], listSessions: () => [], getSession: () => undefined }) as never, new EventEmitter() as never,
    { enabled: true, port: 9900, toSafeObject: () => ({}) } as never, undefined,
    { audience: registry, getNativeRuntime: () => ({ records: new SessionRecords(), fills }) as never },
  );
  const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, close: vi.fn(), send: (raw: string) => deliver(raw) });
  server.addClient(ws, own ? 'local' : 'a-phone', '127.0.0.1', own ? { owner: true } : {});
  hostSide = { client: [...server.clients].find((c: any) => c.ws === ws) };
  chats = new RemoteChats({
    fills, phoneView: PHONE_VIEW, isLocalSession: () => !!here, chatOfVersion: () => CHAT,
    // as ipc-handlers.ts wires it; a phone with its own backend has no window at all
    defaultWindowId: () => (own ? PHONE_VIEW : WINDOW),
    toWindow: (id, channel, args) => {
      if (id === PHONE_VIEW) server.sendToPhoneViews(phoneMessages(channel, args), args, fills);
      else if (screen === 'computer' && channel === 'session:refill') refill?.(args[0] as string);
      else if (screen === 'computer') fireBridge(WINDOW_EVENTS[channel] ?? channel, ...args);
    },
  });
  bindRemoteChats(chats);
  bindSessionOps({} as never); // the computer's session handlers answer once bound; a watched chat needs nothing more from them
}

const WINDOW_EVENTS: Record<string, string> = { 'session:created': 'sessionCreated', 'session:replaced': 'sessionReplaced', 'transcript:event': 'transcriptEvent', 'session:destroyed': 'sessionDestroyed' };

async function mount(screen: Screen): Promise<void> {
  computer(screen);
  setConnectionMode(screen === 'paired phone' ? 'remote' : 'local'); // before mounting: a connection does not change under a running app
  app = await mountBusyApp({
    sessions: 2,
    beforeMount: (claude) => {
      const session = claude.session;
      claude.session = new Proxy({}, { get: (_t, k: string) => {
        if (k === 'onRefill' && screen === 'computer') return (cb: (id: string) => void) => { refill = cb; return () => { refill = null; }; };
        if (k === 'onWatchState' || k === 'onRefill') return shim.session[k];
        if (k === 'queue') return { action: (id: string, a: any) => (chats.owns(id) ? chats.queueAction(id, a) : session.queue.action(id, a)) };
        if (k === 'open') return (req: { sessionId: string }) => {
          if (here && !chats.owns(req.sessionId)) return Promise.resolve({ ok: true, epoch: 'mine', headSeq: 0, resume: 'page', before: [], after: [], facts: { working: false, attention: 'ok' }, page: { events: here.map((text, i) => ({ type: 'user-message', sessionId: req.sessionId, uuid: `h${i}`, timestamp: 900 + i, data: { text } })), cursor: null, hasMore: false } });
          if (!chats.owns(req.sessionId)) return session.open(req);
          return screen === 'computer' ? Promise.resolve(findChannel('session:open')!.handler(req, { door: 'desktop', windowId: WINDOW, runtime: { fills } } as never)) : shim.session.open(req);
        };
        if (k === 'destroy') return (...a: unknown[]) => { destroys.push(a); return session.destroy(...a); };
        return session[k];
      } });
    },
  });
}
/** What the phone's shim hears is what the App is told. */
function listenThroughShim(): void {
  const channels = { sessionCreated: 'session:created', sessionDestroyed: 'session:destroyed', sessionReplaced: 'session:replaced', transcriptEvent: 'transcript:event' };
  for (const [key, channel] of Object.entries(channels)) offs.push([channel, shim.on[key]((...a: unknown[]) => { fireBridge(key, ...a); })]);
}
/** From here the app has the phone's layout. Set after mounting because the harness opens tabs through the computer's tab menu. */
function becomePhone(): void { listenThroughShim(); (window as any).__PLATFORM__ = 'android'; }

const shown = () => document.body.textContent ?? '';
const box = () => document.querySelector<HTMLTextAreaElement>('textarea.input-bar-textarea');
const say = async (id: string, text: string) => {
  await act(async () => { await app.emit('transcriptEvent', { type: 'user-message', sessionId: id, uuid: text, timestamp: Date.now(), data: { text } }); });
  await app.wait(400);
};

/** What the computer does when the chat moves (move-follow.ts): end its copy, show the other device's, name the swap. */
async function movesAway(screen: Screen, old: string, next: string, provider: 'claude' | 'native', said: string[]) {
  const there = otherDevice(next, said);
  await act(async () => {
    if (screen === 'computer') fireBridge('sessionReplaced', old, '', CHAT);
    else server.broadcast({ type: 'session:replaced', payload: { oldId: old, newId: '', chatId: CHAT } });
  });
  await app.wait(300);
  expect(box(), 'the chat stays on screen while the view is being fetched').not.toBeNull();
  expect(shown()).toContain('BASE words');
  await act(async () => {
    await chats.show(there as never, { name: 'the chat', cwd: '/p', provider, replacesTab: old });
    if (screen === 'computer') chats.endedInto(WINDOW, old, next); else server.broadcast({ type: 'session:replaced', payload: { oldId: old, newId: next } });
  });
  await app.wait(2000);
  return there;
}

beforeEach(() => { here = null; destroys.length = 0; lastVisible.clear(); vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); });
afterEach(() => {
  try { expect(app?.crashes() ?? []).toEqual([]); }
  finally { for (const [channel, cb] of offs.splice(0)) shim.off(channel, cb); cleanup(); vi.useRealTimers(); bindRemoteChats(null); bindSessionOps(null); server?.stop?.(true); hostSide = null; delete (window as any).__PLATFORM__; setConnectionMode('local'); }
});

describe('the chat on screen starts running on another device', () => {
  for (const screen of ['computer', 'paired phone', 'own backend'] as const) {
    for (const kind of ['claude', 'native'] as const) {
      for (const how of ['moved by the person', 'lost the line, both went on'] as const) {
        it(`${screen}, ${kind === 'claude' ? 'Claude Code' : 'built-in'} chat, ${how}: stays on screen and shows that device's messages`, async () => {
          await mount(screen);
          const old = app.sessionIds[kind === 'claude' ? 0 : 1];
          const next = kind === 'claude' ? 'host-session-9' : old;
          await app.switchTo(old);
          if (screen !== 'computer') becomePhone();
          await say(old, 'BASE words');
          if (how !== 'moved by the person') await say(old, 'THIS SIDE words');
          const said = how === 'moved by the person' ? ['BASE words'] : ['BASE words', 'MAIN words'];
          const there = await movesAway(screen, old, next, kind, said);
          expect(lastVisible.get(next), 'the view of the other device is the chat on screen').toBe(true);
          expect(getWatchState(next)?.hostDevice, 'this screen knows it is watching that device').toBe('DESKTOP');
          expect(shown()).toContain(said[said.length - 1]);
          expect(shown()).not.toContain('THIS SIDE words');
          await act(async () => { there.say('WRITTEN LATER words'); });
          await app.wait(500);
          expect(shown()).toContain('WRITTEN LATER words');
        });
      }
    }
  }
  it('computer, built-in chat pulled here under the same id: the view becomes this computer\'s copy and stays', async () => {
    await mount('computer');
    const id = app.sessionIds[1];
    await app.switchTo(id);
    await say(id, 'BASE words');
    await movesAway('computer', id, id, 'native', ['BASE words']);
    await act(async () => { here = ['BASE words', 'PULLED words']; chats.closeWatchesOf(CHAT, id); });
    await app.wait(1500);
    expect(lastVisible.get(id)).toBe(true);
    expect(shown()).toContain('PULLED words');
    expect(box()).not.toBeNull();
  });
  for (const view of [true, false]) {
    it(`"Continue here" that resumes a chat replacing ${view ? 'a view of another device ends only the view' : 'a chat of this computer ends only that running chat'}`, async () => {
      await mount('computer');
      const old = app.sessionIds[0];
      await app.switchTo(old);
      await say(old, 'BASE words');
      let tab = old;
      if (view) { tab = 'host-session-9'; await movesAway('computer', old, tab, 'claude', ['BASE words']); }
      let answered: boolean | undefined;
      await act(async () => { window.dispatchEvent(new CustomEvent('youcoded:resume-here', { detail: { claudeSessionId: 'conv-1', projectSlug: 's', projectPath: '/p', provider: 'claude', replaceSessionId: tab, onResult: (ok: boolean) => { answered = ok; } } })); });
      await app.wait(3000);
      expect(answered).toBe(true);
      expect(destroys).toEqual([[tab, { only: view ? 'view' : 'running' }]]);
    });
  }
  it('a phone that reconnects is told about the view again, so it stays', async () => {
    computer('paired phone');
    await chats.show(otherDevice('host-session-9', ['BASE words']) as never, { name: 'the chat', cwd: '/p' });
    const frames: any[] = [];
    hostSide.client.ws.send = (raw: string) => frames.push(JSON.parse(raw));
    server.sendHello(hostSide.client);
    expect(frames.filter((f) => f.type === 'session:created').map((f) => f.payload.id)).toEqual(['host-session-9']);
    bindSessionOps({ sessionManager: { listSessions: () => [] }, stampProviderTypes: (list: unknown[]) => list } as never);
    const listed = await findChannel('session:list')!.handler(undefined, { door: 'remote' } as never) as Array<{ id: string }>;
    expect(listed.map((i) => i.id)).toEqual(['host-session-9']);
    const another = await findChannel('session:list')!.handler(undefined, { door: 'remote', peer: true } as never) as unknown[];
    expect(another).toEqual([]);
  });
  for (const screen of ['computer', 'paired phone', 'own backend'] as const) {
    it(`${screen}: the watched chat is started again under another session id while a sent message waits: same tab, the reply shows, nothing is offered again`, async () => {
      await mount(screen);
      const old = app.sessionIds[0];
      await app.switchTo(old);
      if (screen !== 'computer') becomePhone();
      await say(old, 'BASE words');
      const there = await movesAway(screen, old, 'host-session-9', 'claude', ['BASE words']);
      await act(async () => {
        fireEvent.change(box()!, { target: { value: 'TYPED words' } });
        fireEvent.keyDown(box()!, { key: 'Enter' });
      });
      await app.wait(1000);
      await act(async () => { there.restart('host-session-10', [['user-message', 'BASE words'], ['user-message', 'TYPED words'], ['assistant-text', 'THE ANSWER words']]); });
      await app.wait(120_000);
      expect(lastVisible.get('host-session-9'), 'the same tab is still the chat on screen').toBe(true);
      expect(shown()).toContain('THE ANSWER words');
      expect(shown()).toContain('AFTER THE RESTART words');
      expect(shown()).not.toContain('Not sure this was sent');
      expect(shown().split('TYPED words').length - 1, 'the message is shown once').toBe(1);
      expect(box()!.value).toBe('');
    });
  }
});
