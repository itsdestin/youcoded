// @vitest-environment jsdom
// While Claude Code is on a question before a chat starts: a message waits here and is never typed into it,
// and a screen that opens later is handed its card.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { sendToClaudeCode } from '../src/renderer/state/submit-outgoing';
import { useStartingSends, cancelStartingSend } from '../src/renderer/state/starting-sends';
import { readComposerDraft } from '../src/renderer/components/composer-draft-recovery';
import { keepDraftForChat, claimDraftForChat, draftKeyOf } from '../src/renderer/state/chat-draft';
import { noteExitChoice } from '../src/renderer/state/declined-exit';
import { ClaudeQueueRuntime } from '../src/main/claude-queue-runtime';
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

  it('is never typed when the chat ends instead of starting, and the chat opened again has the words', async () => {
    keepDraftForChat('claude-code:conv-b', 'b'); // what the closing tab does (use-tab-replaced.ts onEnding)
    noteExitChoice('b', 'No, exit');
    const state = { reply: starting as any };
    const s = send(state, 'b');
    await vi.advanceTimersByTimeAsync(2000);
    state.reply = { status: 'rejected', message: 'The chat has ended.' };
    await vi.advanceTimersByTimeAsync(2000);
    expect([s.sendInput.mock.calls.length, s.control.mock.calls.length]).toEqual([0, 0]);
    claimDraftForChat('conv-b', 'b2');
    expect(readComposerDraft(`composer:${draftKeyOf('b2')}`)?.text).toBe('hello');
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
  it('is handed to a screen that opens or reloads after it was raised', () => {
    const rig = makeRig();
    rig.live.showPrompt(S, { promptId: 'p1', title: 'Trust This Folder?', buttons: [{ label: 'Yes', input: '1' }] });
    expect(rig.records.liveFill(S).filter((e) => (e.payload as { kind?: string }).kind === 'prompt-show')).toHaveLength(1);
    rig.live.dismissPrompt(S, 'p1');
    expect(rig.records.liveFill(S).filter((e) => (e.payload as { kind?: string }).kind === 'prompt-show')).toHaveLength(0);
  });
});

describe('the computer reading a question', () => {
  // A question prints once and then stands still: if the one look comes before the text is taken in, nothing looks again.
  it('reads it even when the look came before the terminal had taken the text in', async () => {
    const rig = makeRig();
    rig.records.begin(S);
    rig.screens.refresh(S);
    rig.holdParsing();
    rig.output('\x1b[2J\x1b[H' + '─'.repeat(70) + '\r\n /home/me\r\n\r\n This is your home folder, so Yes lasts for this session only.\r\n Files here can run code without asking.\r\n\r\n Learn more: https://code.claude.com/docs/en/permissions\r\n\r\n ❯ No, exit\r\n   Yes, I trust this folder\r\n\r\n Enter to confirm · Esc to cancel');
    await rig.advance(2000);
    rig.parse();
    await rig.settle();
    await rig.advance(2000);
    expect(rig.lives().filter((l) => l.kind === 'prompt-show').map((l) => l.title)).toEqual(['Trust This Folder?']);
  });
});
