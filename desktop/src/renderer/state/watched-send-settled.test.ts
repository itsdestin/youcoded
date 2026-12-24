// @vitest-environment jsdom
// A message sent into a chat another device runs: the recorded line can come back BEFORE the send's answer does (two different messages over the
// network). The words are then in the chat, and a second, forever-waiting bubble must never be drawn: after a move it read "Not sure this was sent".
import { describe, it, expect, beforeEach } from 'vitest';
import { sendToNative } from './submit-outgoing';
import { chatReducer } from './chat-reducer';
import { dueStaleSends } from './stale-sends';
import type { ChatAction, ChatState } from './chat-types';

let state: ChatState = new Map();
const dispatch = (a: ChatAction) => { state = chatReducer(state, a); };
const base = { provider: 'native' as const, sessionId: 's', ptyText: 'two', originalText: 'two', content: 'two', paths: [] as string[], dispatch };
const line = (uuid: string) => dispatch({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: 's', uuid, text: 'two', timestamp: Date.now() });
const mine = () => state.get('s')!.timeline.filter((e) => e.kind === 'user');
const host = (send: () => Promise<unknown>) => { (window as any).claude = { native: { send }, session: {} }; };
const late = () => dueStaleSends(state.get('s')!.timeline, Date.now() + 120_000);

beforeEach(() => { state = new Map(); dispatch({ type: 'SESSION_INIT', sessionId: 's' }); });

describe('a sent message whose line is in the chat is settled for good', () => {
  it('the line came before the answer: one bubble, nothing left waiting, also after the chat is filled again', async () => {
    host(async () => { line('u1'); return { status: 'sent' }; });
    await sendToNative(base);
    expect(mine()).toHaveLength(1);
    expect(late()).toEqual([]);
    dispatch({ type: 'SESSION_FILL_RESET', sessionId: 's' });
    expect(mine()).toEqual([]);
  });

  it('the line came and then no answer: no "Not sure this was sent" bubble beside it', async () => {
    host(async () => { line('u1'); throw Object.assign(new Error('timed out'), { outcomeUnknown: true }); });
    await sendToNative(base);
    expect(mine()).toHaveLength(1);
    expect(late()).toEqual([]);
  });

  it('an answer first still draws the bubble, and its line confirms it', async () => {
    line('old');   // the same words, said earlier: it is not this send's line
    host(async () => ({ status: 'sent' }));
    await sendToNative(base);
    expect(mine()).toHaveLength(2);
    line('u2');
    expect(mine().map((e) => (e as { pending?: boolean }).pending)).toEqual([false, false]);
  });

  it('a send the runner said it took is never called "Not sure", whatever the computer running it says later', async () => {
    host(async () => ({ status: 'sent' }));
    const out = await sendToNative(base);
    // moved: the computer that runs it now does not know the send
    dispatch({ type: 'SEND_NOTE', sessionId: 's', sendId: out.sendId, note: 'unsure' });
    dispatch({ type: 'SENDS_STALE', sessionId: 's', messageIds: late(), now: Date.now() + 120_000 });
    expect((mine()[0] as { sendNote?: string }).sendNote).toBeUndefined();
  });

  it.each(['native', 'antigravity'] as const)('a bubble drawn first (%s, a phone) that the runner took is never called "Not sure", even if its line never comes', async (provider) => {
    host(async () => ({ status: 'sent' }));
    await sendToNative({ ...base, provider, instant: true });
    dispatch({ type: 'SENDS_STALE', sessionId: 's', messageIds: late(), now: Date.now() + 120_000 });
    expect(mine()).toHaveLength(1);
    expect((mine()[0] as { sendNote?: string }).sendNote).toBeUndefined();
  });
});
