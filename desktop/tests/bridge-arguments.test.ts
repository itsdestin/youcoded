// @vitest-environment jsdom
// What each window.claude call actually SENDS, on the computer (preload.ts) and on the phone (remote-shim.ts).
// bridge-surface.test.ts proves both sides have every call and use the same channel; it calls everything with
// callbacks only, so it cannot see the arguments. A call that drops an argument looks fine and quietly does the
// wrong thing: a setting that "saves" nothing, a screen read that returns the whole terminal.
// WHY built and called, not read as text: the old per-feature source scans passed on any code that merely
// mentioned the right words.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IPC } from '../src/shared/backend-contract';
import { buildPreload } from './helpers/bridge-build';

// The phone bridge is handed its "an event arrived" function through this one call; keeping it lets a test push
// an event in exactly as the socket would.
let pushToPhone: (type: string, payload: unknown) => void = () => {};
vi.mock('../src/renderer/android-local-bridge', async (orig) => ({
  ...(await orig<typeof import('../src/renderer/android-local-bridge')>()),
  setAndroidHostEventSink: (sink: (type: string, payload: unknown) => void) => { pushToPhone = sink; },
}));

interface Frame { type: string; id?: string; payload?: unknown }
const frames: Frame[] = [];
const realStringify = JSON.stringify;

const pick = (root: any, dotted: string) => dotted.split('.').reduce((o, k) => o?.[k], root);

beforeAll(async () => {
  vi.stubGlobal('WebSocket', class { static OPEN = 1; readyState = 0; send() {} close() {} addEventListener() {} });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  const shim = await import('../src/renderer/remote-shim');
  shim.installShim();
  // WHY through JSON.stringify: every outgoing message is serialised in one place before it is sent or queued, and
  // nothing is connected here, so this sees them all. Fake timers keep the per-request timeouts from outliving the test.
  vi.useFakeTimers();
  vi.spyOn(JSON, 'stringify').mockImplementation(((v: any, ...rest: any[]) => {
    if (v && typeof v === 'object' && typeof v.type === 'string' && 'payload' in v) frames.push(v);
    return (realStringify as any)(v, ...rest);
  }) as typeof JSON.stringify);
  // Nothing is connected, so the bridge's waiting line fills up and says so on every call; that is expected here.
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Calls a phone method and returns the message it sent (undefined when it sent none). */
function onPhone(call: string, ...args: unknown[]): Frame | undefined {
  frames.length = 0;
  const r = pick((window as any).claude, call)(...args);
  if (r && typeof r.catch === 'function') r.catch(() => {});
  return frames[0];
}

// One row per call whose arguments matter: the call, what the page passes, the channel, and the one payload object
// both sides must send. Chosen because the receiving handler reads these keys by name.
const OBJECT_PAYLOADS: Array<{ call: string; args: unknown[]; channel: string; payload: unknown }> = [
  { call: 'terminal.getScreenText', args: ['s1', 40], channel: IPC.TERMINAL_GET_SCREEN_TEXT, payload: { sessionId: 's1', tailRows: 40 } },
  { call: 'models.setSettings', args: ['m1', { ctx: 4096 }], channel: 'models:set-settings', payload: { modelId: 'm1', patch: { ctx: 4096 } } },
  { call: 'models.download', args: ['org/repo', { name: 'Q4' }], channel: 'models:download', payload: { repo: 'org/repo', quant: { name: 'Q4' } } },
  { call: 'marketplaceApi.thumb', args: [{ plugin_id: 'p1', value: 'up' }], channel: 'marketplace:thumb', payload: { plugin_id: 'p1', value: 'up' } },
  { call: 'marketplaceApi.myThumb', args: ['p1'], channel: 'marketplace:thumb:get', payload: { plugin_id: 'p1' } },
  { call: 'marketplaceApi.comment', args: [{ plugin_id: 'p1', text: 'hi' }], channel: 'marketplace:comment', payload: { plugin_id: 'p1', text: 'hi' } },
  { call: 'arcade.leaderboard', args: ['flappy'], channel: 'arcade:leaderboard', payload: { game: 'flappy' } },
  { call: 'arcade.submitScore', args: ['flappy', 31], channel: 'arcade:submit-score', payload: { game: 'flappy', score: 31 } },
  { call: 'arcade.records', args: ['chess'], channel: 'arcade:records', payload: { game: 'chess' } },
  { call: 'arcade.roomTicket', args: ['chess', 'r1'], channel: 'arcade:room-ticket', payload: { game: 'chess', room: 'r1' } },
];

describe('a call that takes arguments sends them as one object, on the computer and on the phone', () => {
  let preload: ReturnType<typeof buildPreload>;
  beforeAll(() => { preload = buildPreload({ trial: false }); });

  it.each(OBJECT_PAYLOADS)('$call (computer)', ({ call, args, channel, payload }) => {
    preload.calls.length = 0;
    const r = pick(preload.api, call)(...args);
    if (r && typeof r.catch === 'function') r.catch(() => {});
    expect(preload.calls).toEqual([{ kind: 'invoke', channel, args: [payload] }]);
  });

  it.each(OBJECT_PAYLOADS)('$call (phone)', ({ call, args, channel, payload }) => {
    const sent = onPhone(call, ...args);
    expect(sent?.type).toBe(channel);
    expect(sent?.payload).toEqual(payload);
  });

  it.each(['arcade.status', 'chatgpt.status', 'chatgpt.signIn', 'chatgpt.cancelSignIn', 'chatgpt.signOut'])(
    '%s sends nothing but the channel, never a stray positional argument (phone)', (call) => {
      const sent = onPhone(call, 'unexpected');
      expect(sent, 'the call must still send its message').toBeDefined();
      expect(sent?.payload).toBeUndefined();
    });

  it('an arcade call with an optional game still sends an object when the game is left out', () => {
    expect(onPhone('arcade.records')?.payload).toEqual({ game: undefined });
  });
});

describe('the phone never sends the Browser\'s picture traffic', () => {
  // WHY: the Browser's pictures and clicks never reach a phone, so these three one-way calls must stay silent there
  // rather than send messages the host refuses.
  it.each([['browser.ackFrame', ['s1']], ['browser.input', ['s1', { type: 'click' }]], ['browser.viewSize', ['s1', 100, 100]]] as const)(
    '%s sends nothing', (call, args) => { expect(onPhone(call, ...args)).toBeUndefined(); });
});

describe('the phone never sends terminal flow control', () => {
  // WHY: the host lifts its brake on a flooding program when it hears a computer window finished drawing. A slow phone
  // that sent the same message would release a brake it has no business touching.
  it.each(['session.ackOutput', 'session.requestRepaint'])('%s on the phone sends nothing', (call) => {
    expect(onPhone(call, 's1', 100)).toBeUndefined();
  });

  it('on the computer, both ride the one-way send channels with the session named', () => {
    const preload = buildPreload({ trial: false });
    preload.api.session.ackOutput('s1', 100);
    preload.api.session.requestRepaint('s1');
    expect(preload.calls).toEqual([
      { kind: 'send', channel: IPC.TERMINAL_ACK, args: [{ sessionId: 's1', chars: 100 }] },
      { kind: 'send', channel: IPC.TERMINAL_REPAINT, args: [{ sessionId: 's1' }] },
    ]);
  });
});

describe('the unsaved-work quit prompt is wired through the window object on the computer', () => {
  it('answering sends the answer on the answer channel, and both prompt events are listened for', () => {
    const preload = buildPreload({ trial: false });
    const answer = { requestId: 'r1', close: false };
    preload.api.window.answerClose(answer);
    const off1 = preload.api.window.onCloseRequest(() => {});
    const off2 = preload.api.window.onCloseRequestCancelled(() => {});
    expect(preload.calls).toEqual([
      { kind: 'invoke', channel: IPC.WINDOW_ANSWER_CLOSE, args: [answer] },
      { kind: 'on', channel: IPC.WINDOW_CLOSE_REQUEST, args: [] },
      { kind: 'on', channel: IPC.WINDOW_CLOSE_REQUEST_CANCELLED, args: [] },
    ]);
    expect(typeof off1).toBe('function');
    expect(typeof off2).toBe('function');
  });
});

describe('support flags: the page hides a feature unless its surface says it is supported', () => {
  const flags = (env: Record<string, string>) => {
    const { api } = buildPreload({ env, trial: false });
    return { native: api.native.supported, openrouter: api.openrouter.supported, chatgpt: api.chatgpt.supported };
  };

  it('on the computer everything is on by default', () => {
    expect(flags({})).toEqual({ native: true, openrouter: true, chatgpt: true });
  });

  it('YOUCODED_NATIVE=0 turns off the built-in assistant and OpenRouter sign-in, not ChatGPT', () => {
    expect(flags({ YOUCODED_NATIVE: '0' })).toEqual({ native: false, openrouter: false, chatgpt: true });
  });

  it('YOUCODED_CHATGPT=0 turns off ChatGPT sign-in only', () => {
    expect(flags({ YOUCODED_CHATGPT: '0' })).toEqual({ native: true, openrouter: true, chatgpt: false });
  });

  it('on the phone, built-in assistant, OpenRouter and ChatGPT start off until the computer says otherwise', () => {
    const c = (window as any).claude;
    expect([c.native.supported, c.openrouter.supported, c.chatgpt.supported]).toEqual([false, false, false]);
  });
});
