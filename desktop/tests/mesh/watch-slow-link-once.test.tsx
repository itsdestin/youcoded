// @vitest-environment jsdom
// A message typed into a chat another computer runs, over a link that is slow or drops, must run there ONCE, however often the person presses Send on the words that came back.
// The real message box and send code on one side, the real watch protocol, send ledger and heartbeat (2 s, as shipped) between; only the chat's program is fake.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
vi.setConfig({ testTimeout: 120_000 });
import { queueBrowserStorage } from '../helpers/queue-browser-storage';
import { ChatProvider } from '../../src/renderer/state/chat-context';
import { SkillProvider } from '../../src/renderer/state/skill-context';
import InputBar from '../../src/renderer/components/InputBar';
import { applyWatchState, resetWatchStates } from '../../src/renderer/state/watch-state';
import { resetChatDraftForTests, syncTabs } from '../../src/renderer/state/chat-draft';
import { AudienceFills } from '../../src/main/audience-fill';
import { RemoteChats, bindRemoteChats } from '../../src/main/mesh-remote-chats';
import { SendLedger, withSendLedger } from '../../src/main/mesh/watch/send-ledger';
import { TYPED_LATE_BEATS, SLOW_LINK_MS, BEAT_MS, typedAnswerWaitMs, START_EXTRA_WAIT_MS } from '../../src/main/mesh/watch/times';
import { IPC } from '../../src/shared/backend-contract';
import { K } from '../../src/main/mesh/watch/wire';
import { settle, watchWorld } from './watch-world';

// jsdom brings its own Uint8Array, which Node's Buffers are not: the mesh's key code checks for it.
vi.hoisted(() => { globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor; });

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
const ID = 'run-1';

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  (global as any).ResizeObserver = NoopResizeObserver;
});
afterEach(() => { cleanup(); resetChatDraftForTests(); resetWatchStates(); bindRemoteChats(null); });

type Kind = 'native' | 'claude' | 'antigravity';

async function world(kind: Kind) {
  const w = await watchWorld(['host', 'watcher'], { beatMs: BEAT_MS });
  const host = w.devs.host; const watcher = w.devs.watcher;
  host.chat.hosted.set('chat-1', 'claim-1');
  host.chat.running.set('chat-1', { sessionId: ID, instance: 'a' });
  /** What the chat's program was actually given. */
  const ran: string[] = [];
  host.chat.onCall = ({ channel, payload }) => {
    const p = payload as any;
    if (channel === 'native:send') { ran.push(p.text); return { status: 'sent' }; }
    if (channel === 'session:send-outcomes') return { epoch: null, outcomes: Object.fromEntries(p.ids.map((i: string) => [i, 'unknown'])) };
    if (p.action?.kind === 'identity') return { status: 'identity', identity: { queueId: '11111111-1111-4111-8111-111111111111', sendEpoch: '22222222-2222-4222-8222-222222222222' } };
    if (p.action?.kind === 'enqueue') { ran.push(p.action.payload.originalText); return { status: 'queued', itemId: p.action.payload.sendId, sendId: p.action.payload.sendId }; }
    return { status: 'rejected' };
  };
  const chat = host.chat;
  const plain = { call: chat.call.bind(chat) };
  chat.call = (withSendLedger(plain as never, () => 'native:c', new SendLedger('')) as unknown as typeof plain).call;
  const rc = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { if (channel === IPC.SESSION_WATCH_STATE) for (const e of args as any[]) applyWatchState(e); }, isLocalSession: () => false, defaultWindowId: () => 7, reopen: async () => ({ ok: false, reason: 'no' }) });
  bindRemoteChats(rc);
  (window as any).claude = {
    native: { supported: true, send: (s: string, t: string, a: string[], id: string) => rc.nativeSend(s, t, a ?? [], id) },
    session: { sendInput: vi.fn(), queue: { action: (s: string, a: any) => rc.queueAction(s, a) }, sendOutcomes: (s: string, ids: string[]) => rc.sendOutcomes(s, ids) },
    mesh: { state: async () => ({ on: true }), uploadAttachment: async () => ({ ok: true, path: '/host/notes.txt' }) },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
  const proxy = watcher.watching.client.watch(host.hex, 'chat-1');
  const showing = rc.show(proxy, {}); await settle(); await showing;
  syncTabs([ID]);
  render(<ChatProvider><SkillProvider><InputBar sessionId={ID} provider={kind} /></SkillProvider></ChatProvider>);

  const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
  const type = (t: string) => act(() => { fireEvent.change(box(), { target: { value: t } }); });
  const enter = () => act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); await settle(); });
  const pass = async (ms: number) => { for (let i = 0; i < ms; i += 1_000) await act(async () => { await w.clock.advance(1_000); }); };
  /** The link gets this slow a little at a time, so the view never calls the computer offline. */
  const slow = async (out: number, back: number) => {
    for (let i = 1; i <= 3; i++) { host.lag = (out * i) / 3; watcher.lag = (back * i) / 3; await pass(4_000); }
    await pass(out + back);
    expect(rc.stateOf(ID)?.state).toBe('live');
  };
  /** Only the answers to the message are held up: the sender gives up, the message arrived. (A Claude Code chat asks its queue's number first: that answer is let through.) */
  const holdAnswers = (ms: number) => { let n = 0; watcher.hold = (k) => (k === K.result && ++n >= (kind === 'claude' ? 2 : 1) ? ms : 0); };
  const send = async (words: string) => { await type(words); await enter(); };
  return { w, host, watcher, rc, ran, box, type, enter, send, pass, slow, holdAnswers };
}

/** Long enough for the sender to have given up. */
const GIVEN_UP = typedAnswerWaitMs(BEAT_MS) + 2_000;

describe('the two ends\' waits are set from each other', () => {
  it('a sender waits longer than the running computer goes on taking the message, there and back', () => {
    const oldestTaken = (TYPED_LATE_BEATS + 1) * BEAT_MS;
    expect(typedAnswerWaitMs(BEAT_MS)).toBeGreaterThanOrEqual(oldestTaken + START_EXTRA_WAIT_MS);
    expect(TYPED_LATE_BEATS * BEAT_MS).toBe(SLOW_LINK_MS);
  });
});

for (const kind of ['native', 'claude', 'antigravity'] as const) {
  describe(`a ${kind} chat run by another computer`, () => {
    it('8 s there and 6.5 s back: the words never come back, and it runs once', async () => {
      const x = await world(kind);
      await x.slow(8_000, 6_500);
      await x.send('hello');
      await x.pass(16_000);
      expect(x.box().value).toBe('');
      await x.pass(30_000);
      expect(x.ran).toEqual(['hello']);
    });

    it('arrives, the answer is too late, Send again: runs once and the box is emptied', async () => {
      const x = await world(kind);
      x.holdAnswers(GIVEN_UP + 13_000);
      await x.send('hello');
      await x.pass(GIVEN_UP);
      expect(x.box().value).toBe('hello');
      expect(x.ran).toEqual(['hello']);
      x.watcher.hold = undefined;
      await x.enter();
      await x.pass(20_000);
      expect(x.ran).toEqual(['hello']);
      expect(x.box().value).toBe('');
    });

    it('arrives, the answer comes late: the box is emptied by itself, and the same words typed afterwards are a new message', async () => {
      const x = await world(kind);
      x.holdAnswers(GIVEN_UP + 8_000);
      await x.send('hello');
      await x.pass(GIVEN_UP);
      expect(x.box().value).toBe('hello');
      await x.pass(12_000);
      expect(x.box().value).toBe('');
      x.watcher.hold = undefined;
      await x.send('hello');
      await x.pass(4_000);
      expect(x.ran).toEqual(['hello', 'hello']);
    });

    it('a late answer leaves edited words alone, and they are a new message', async () => {
      const x = await world(kind);
      x.holdAnswers(GIVEN_UP + 8_000);
      await x.send('hello');
      await x.pass(GIVEN_UP);
      await x.type('hello, and more');
      await x.pass(12_000);
      expect(x.box().value).toBe('hello, and more');
      x.watcher.hold = undefined;
      await x.enter();
      await x.pass(4_000);
      expect(x.ran).toEqual(['hello', 'hello, and more']);
    });

    it('the first is lost on the way, Send again: runs once', async () => {
      const x = await world(kind);
      let lost = 0;
      x.host.hold = (k) => (k === K.call && x.ran.length === 0 && lost === 0 && ++lost ? null : 0);
      // (a Claude Code chat asks the queue's number first: that question is let through)
      if (kind === 'claude') { let calls = 0; x.host.hold = (k) => (k === K.call && ++calls === 2 ? null : 0); }
      await x.send('hello');
      await x.pass(GIVEN_UP);
      expect(x.box().value).toBe('hello');
      expect(x.ran).toEqual([]);
      await x.enter();
      await x.pass(8_000);
      expect(x.ran).toEqual(['hello']);
      expect(x.box().value).toBe('');
    });

    it('the second overtakes the first (the computer dropped off the relay for a moment): runs once', async () => {
      const x = await world(kind);
      let calls = 0; const slowOne = kind === 'claude' ? 2 : 1;
      x.host.hold = (k) => (k === K.call && ++calls === slowOne ? 12_000 : 0);
      await x.send('hello');
      await act(async () => { x.watcher.watching.client.setDevicePresent(x.host.hex, false); await settle(); });
      expect(x.box().value).toBe('hello');   // said at once, not after the long wait
      await act(async () => { x.watcher.watching.client.setDevicePresent(x.host.hex, true); await settle(); });
      await x.pass(2_000);
      await x.enter();
      await x.pass(20_000);
      expect(x.ran).toEqual(['hello']);
      expect(x.box().value).toBe('');
    });

    it('with a file: the same words and file keep their number', async () => {
      const x = await world(kind);
      await act(async () => { window.dispatchEvent(new CustomEvent('buddy:attach-file', { detail: { filePath: '/here/notes.txt' } })); await settle(); });
      x.holdAnswers(GIVEN_UP + 13_000);
      await x.send('read this');
      await x.pass(GIVEN_UP);
      expect(x.box().value).toBe('read this');
      x.watcher.hold = undefined;
      await x.enter();
      await x.pass(20_000);
      expect(x.ran).toHaveLength(1);
      expect(x.box().value).toBe('');
    });
  });
}
