// @vitest-environment jsdom
// The Antigravity send path (slice 2b): native:send answers (sent / failed / thrown), the bubble-first draw, the existing queue strip for a mid-turn
// send, and "can't tell" handling - all without a PTY write.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { sendToNative, sendAgain } from '../src/renderer/state/submit-outgoing';
import { resetNativeStartups } from '../src/renderer/state/native-startup-store';
import { resetPendingForTests } from '../src/renderer/state/pending-action';
import { sendsThroughNativeChannel } from '../src/shared/session-capabilities';

const S = 'agy-1';
let send: ReturnType<typeof vi.fn>;
let sendInput: ReturnType<typeof vi.fn>;
let state: any;
const dispatch = (a: any) => { state = chatReducer(state, a); };
const base = (over: object = {}) => ({ sessionId: S, provider: 'antigravity' as const, ptyText: 'hello', content: 'hello', paths: [] as string[], dispatch, ...over });
const session = () => state.get(S);
const bubbles = () => session().timeline.filter((e: any) => e.kind === 'user');

beforeEach(() => {
  send = vi.fn();
  sendInput = vi.fn();
  (window as any).claude = { native: { send }, session: { sendInput, canSend: () => true } };
  state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S } as any);
});
afterEach(() => { resetNativeStartups(); resetPendingForTests(); delete (window as any).claude; });

describe('an Antigravity send goes through native:send, never the PTY', () => {
  it('delivered: the bubble is drawn once, pending until the recorded line confirms it', async () => {
    send.mockResolvedValue({ status: 'sent' });
    const out = await sendToNative(base({ instant: true }));
    expect(out.status).toBe('sent');
    expect(send).toHaveBeenCalledWith(S, 'hello', [], expect.any(String));
    expect(sendInput).not.toHaveBeenCalled();
    expect(bubbles()).toHaveLength(1);
    expect(bubbles()[0].pending).toBe(true);
  });

  it('not sent (the host refused): the bubble comes down and the caller is told, so the draft is kept', async () => {
    send.mockResolvedValue({ status: 'failed', reason: 'not-live' });
    const out = await sendToNative(base({ instant: true }));
    expect(out.status).toBe('failed');
    expect(bubbles()).toHaveLength(0);
  });

  it('uncertain (main threw because agy may have seen it): never resent, reported as failed-without-an-answer', async () => {
    send.mockRejectedValue(new Error('Antigravity stopped before it confirmed the message.'));
    const out = await sendToNative(base({ midTurn: true }));
    expect(out).toMatchObject({ status: 'failed', result: undefined });
    expect(send).toHaveBeenCalledTimes(1);
    expect(session().queuedMessages).toHaveLength(0);
  });

  it('a lost connection (outcomeUnknown) draws the bubble with "not sure this was sent" and asks the record', async () => {
    send.mockRejectedValue(Object.assign(new Error('timed out'), { outcomeUnknown: true }));
    const out = await sendToNative(base({ midTurn: true }));
    expect(out.status).toBe('unsure');
    expect(bubbles()[0].sendNote).toBe('unsure');
  });
});

describe('a lost connection after the recorded line already arrived', () => {
  it('keeps the one confirmed bubble and draws no second pending one', async () => {
    let reject!: (e: unknown) => void;
    send.mockReturnValue(new Promise((_, r) => { reject = r; }));
    const pending = sendToNative(base({ midTurn: true }));
    dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'u1', text: 'hello', timestamp: 2, sendId: send.mock.calls[0][3] } as any); // the line takes the row first
    reject(Object.assign(new Error('timed out'), { outcomeUnknown: true }));
    expect((await pending).status).toBe('unsure');
    expect(bubbles().map((b: any) => [b.message.content, b.pending, b.uuid])).toEqual([['hello', false, 'u1']]);
    expect(session().queuedMessages).toHaveLength(0);
  });
});

describe('a message sent mid-turn waits in the existing queue strip', () => {
  it('shows as a waiting row (no bubble) until the recorded line takes it, then the bubble lands', async () => {
    let resolve!: (v: unknown) => void;
    send.mockReturnValue(new Promise((r) => { resolve = r; }));
    const pending = sendToNative(base({ midTurn: true }));
    expect(session().queuedMessages.map((q: any) => q.content)).toEqual(['hello']);
    expect(bubbles()).toHaveLength(0);
    resolve({ status: 'sent' });
    await pending;
    // The recorded user line (agy emits it when it takes the message) removes the row by content and draws the bubble.
    dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'u1', text: 'hello', timestamp: 2, sendId: send.mock.calls[0][3] } as any);
    expect(session().queuedMessages).toHaveLength(0);
    expect(bubbles().map((b: any) => b.message.content)).toEqual(['hello']);
  });

  it('an answer that beats the recorded line turns the row into a pending bubble, never into nothing; the line then confirms that one bubble', async () => {
    send.mockResolvedValue({ status: 'sent' });
    await sendToNative(base({ midTurn: true }));
    expect(session().queuedMessages).toHaveLength(0);
    expect(bubbles().map((b: any) => [b.message.content, b.pending])).toEqual([['hello', true]]);
    dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'u1', text: 'hello', timestamp: 2, sendId: send.mock.calls[0][3] } as any);
    expect(bubbles().map((b: any) => [b.message.content, b.pending, b.uuid])).toEqual([['hello', false, 'u1']]);
  });

  it('a refused mid-turn send takes its row away', async () => {
    send.mockResolvedValue({ status: 'failed', reason: 'not-live' });
    await sendToNative(base({ midTurn: true }));
    expect(session().queuedMessages).toHaveLength(0);
  });
});

describe('who rides native:send', () => {
  it('native and antigravity do; Claude Code, a shell and an unknown value do not', () => {
    expect(sendsThroughNativeChannel('native')).toBe(true);
    expect(sendsThroughNativeChannel('antigravity')).toBe(true);
    expect(sendsThroughNativeChannel('claude')).toBe(false);
    expect(sendsThroughNativeChannel('shell')).toBe(false);
    expect(sendsThroughNativeChannel('whatever')).toBe(false);
    expect(sendsThroughNativeChannel(undefined)).toBe(false);
  });

  it('Send again on an Antigravity bubble sends through native:send (a new send), never to a PTY', async () => {
    send.mockResolvedValue({ status: 'sent' });
    dispatch({ type: 'USER_PROMPT', sessionId: S, content: 'hello', timestamp: 1, sendId: 'old' } as any);
    dispatch({ type: 'SEND_NOTE', sessionId: S, sendId: 'old', note: 'not-sent' } as any);
    sendAgain({ sessionId: S, sendId: 'old', provider: 'antigravity', content: 'hello', attachments: [], dispatch });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sendInput).not.toHaveBeenCalled();
  });

  it('a send for a Claude Code or shell provider never reaches the native channel helper', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // The provider check throws inside the send's own try, so it comes out as a refused send (the draft is kept), and nothing is written anywhere.
    expect((await sendToNative(base({ provider: 'claude' }))).status).toBe('failed');
    expect(send).not.toHaveBeenCalled();
    expect(sendInput).not.toHaveBeenCalled();
  });
});

describe('a line agy refused is taken back (message-undelivered)', () => {
  it('removes the recorded bubble (stamped at send time) so the retained copy is the only one, and keeps the running turn\'s spinner', async () => {
    const { handleAgySideUpdate } = await import('../src/renderer/state/agy-side-feed');
    dispatch({ type: 'USER_PROMPT', sessionId: S, content: 'steer', timestamp: 1, sendId: 's1' } as any);
    dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'u9', text: 'steer', timestamp: 2 } as any);
    expect(bubbles().map((b: any) => b.uuid)).toEqual(['u9']);
    handleAgySideUpdate({ sessionId: S, update: { kind: 'message-undelivered', uuid: 'u9', text: 'steer' } }, dispatch);
    expect(bubbles()).toHaveLength(0);
    expect(session().queuedMessages).toHaveLength(0);
  });
  it('leaves other bubbles alone, and an unknown uuid is a no-op', async () => {
    const { handleAgySideUpdate } = await import('../src/renderer/state/agy-side-feed');
    dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'a', text: 'one', timestamp: 1 } as any);
    dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid: 'b', text: 'two', timestamp: 2 } as any);
    handleAgySideUpdate({ sessionId: S, update: { kind: 'message-undelivered', uuid: 'zzz', text: 'two' } }, dispatch);
    expect(bubbles().map((b: any) => b.uuid)).toEqual(['a', 'b']);
    handleAgySideUpdate({ sessionId: S, update: { kind: 'message-undelivered', uuid: 'b', text: 'two' } }, dispatch);
    expect(bubbles().map((b: any) => b.uuid)).toEqual(['a']);
  });
});
