// @vitest-environment jsdom
// While Claude Code is on a question before a chat starts: a message waits here and is never typed into it,
// and its card can be got from the question's state by a screen that missed the event.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { sendToClaudeCode } from '../src/renderer/state/submit-outgoing';
import { useStartingSends, cancelStartingSend } from '../src/renderer/state/starting-sends';
import { ClaudeQueueRuntime } from '../src/main/claude-queue-runtime';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { makeRig, S } from './helpers/screens-rig';

beforeEach(() => { vi.useFakeTimers(); Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }); });
afterEach(() => { vi.useRealTimers(); delete (window as any).claude; window.localStorage.clear(); });

const starting = { status: 'rejected', message: 'x', retryable: true, starting: true };
const identity = { status: 'identity', identity: { queueId: 'root', sendEpoch: 'epoch' } };

const send = (state: { reply: any }, sessionId: string) => {
  const action = vi.fn(async (_s: string, a: any) => (a.kind === 'identity' ? state.reply : { status: 'queued' }));
  const sendInput = vi.fn();
  const control = vi.fn();
  (window as any).claude = { session: { queue: { action }, sendInput, control } };
  const dispatch = vi.fn();
  sendToClaudeCode({ sessionId, provider: 'claude', ptyText: 'hello', content: 'hello', paths: [], drawNow: true, dispatch });
  const bubbles = () => dispatch.mock.calls.filter(([a]) => a.type === 'USER_PROMPT').length - dispatch.mock.calls.filter(([a]) => a.type === 'SEND_DISCARD').length;
  const enqueued = () => action.mock.calls.filter(([, a]) => a.kind === 'enqueue').length;
  return { sendInput, control, bubbles, enqueued, rows: renderHook(() => useStartingSends(sessionId)) };
};

describe('a message sent while the chat is on a start question', () => {
  it('waits as a row, far past any time limit, then goes out once', async () => {
    const state = { reply: starting as any };
    const s = send(state, 'a');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    s.rows.rerender();
    expect(s.rows.result.current).toHaveLength(1);
    expect([s.bubbles(), s.enqueued(), s.sendInput.mock.calls.length]).toEqual([0, 0, 0]);
    state.reply = identity;
    await vi.advanceTimersByTimeAsync(2000);
    s.rows.rerender();
    expect(s.rows.result.current).toHaveLength(0);
    expect([s.bubbles(), s.enqueued(), s.sendInput.mock.calls.length]).toEqual([1, 1, 0]);
  });

  it('is never typed when the chat ends instead of starting', async () => {
    const state = { reply: starting as any };
    const s = send(state, 'b');
    await vi.advanceTimersByTimeAsync(2000);
    state.reply = { status: 'rejected', message: 'The chat has ended.' };
    await vi.advanceTimersByTimeAsync(2000);
    expect([s.sendInput.mock.calls.length, s.control.mock.calls.length]).toEqual([0, 0]);
  });

  it('is typed once when the started chat has no queue of its own', async () => {
    const state = { reply: starting as any };
    const s = send(state, 'd');
    await vi.advanceTimersByTimeAsync(2000);
    state.reply = { status: 'unavailable' };
    (window as any).claude.session.control = undefined;
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.sendInput.mock.calls.length).toBe(1);
  });

  it('can be thrown away while it waits', async () => {
    const state = { reply: starting as any };
    const s = send(state, 'c');
    await vi.advanceTimersByTimeAsync(2000);
    s.rows.rerender();
    cancelStartingSend(s.rows.result.current[0].queueId);
    state.reply = identity;
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.enqueued()).toBe(0);
  });

  it('the computer says "starting" before the chat has a queue, never "no queue here"', async () => {
    const runtime = (awaitingStart: boolean) => new ClaudeQueueRuntime({ userDataRoot: () => '/nowhere', bridge: { setQueueInitializer: vi.fn(), on: vi.fn() } as any, manager: { getSession: () => ({ awaitingStart }) } as any, inputSafe: () => false, working: () => false, publish: vi.fn(), noteSend: vi.fn() });
    expect(await runtime(true).action('s', { kind: 'identity' })).toMatchObject({ starting: true });
    expect(await runtime(false).action('s', { kind: 'identity' })).toEqual({ status: 'unavailable' });
    const gone = new ClaudeQueueRuntime({ userDataRoot: () => '/nowhere', bridge: { setQueueInitializer: vi.fn(), on: vi.fn() } as any, manager: { getSession: () => undefined } as any, inputSafe: () => false, working: () => false, publish: vi.fn(), noteSend: vi.fn() });
    expect(await gone.action('s', { kind: 'identity' })).toMatchObject({ status: 'rejected' });
  });
});

describe('the card of an open question', () => {
  const show = (state: any, p: any) => chatReducer(state, { type: 'SHOW_PROMPT', sessionId: S, promptId: p.promptId, instance: p.instance, title: p.title, buttons: p.buttons });

  it('is said again while open, draws for a screen that missed it, and changes nothing on one that has it', async () => {
    const rig = makeRig();
    rig.live.showPrompt(S, { promptId: 'p1', title: 'Trust This Folder?', buttons: [{ label: 'Yes', input: '1' }] });
    const first = rig.lives().at(-1);
    await rig.advance(7000);
    const later = rig.lives().filter((l) => l.kind === 'prompt-show').slice(1);
    expect(later.length).toBeGreaterThanOrEqual(2);
    // a screen that missed the first event
    const missed = show(new Map(), later[0]);
    expect(missed.get(S)!.timeline.filter((e) => e.kind === 'prompt')).toHaveLength(1);
    // a screen that has it, and answered it
    const answered = chatReducer(show(new Map(), first), { type: 'COMPLETE_PROMPT', sessionId: S, promptId: 'p1', selection: 'Yes' });
    expect(show(answered, later[0])).toBe(answered);
    rig.live.dismissPrompt(S, 'p1');
    const n = rig.lives().length;
    await rig.advance(7000);
    expect(rig.lives()).toHaveLength(n);
  });
});
