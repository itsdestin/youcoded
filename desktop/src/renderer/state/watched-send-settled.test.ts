// @vitest-environment jsdom
// A message sent into a chat another device runs: the recorded line can come back BEFORE the send's answer does (two different messages over the
// network). The words are then in the chat, and a second, forever-waiting bubble must never be drawn: after a move it read "Not sure this was sent".
import { describe, it, expect, beforeEach } from 'vitest';
import { sendToNative, retainFailedOutgoing } from './submit-outgoing';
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

  // Recorded lines carry no send id, so a line with the same words may be anyone's: another screen's, or an earlier queued "continue". Words a person
  // typed stay on screen in every order, except where the runner says it took them (then its own line draws them, whenever it comes).
  const orders = ['no line', 'a line before the answer', 'a line after the answer'] as const;
  const table = (['taken', 'refused', 'timed out'] as const).flatMap((answer) => orders.map((when) => [answer, when] as const));
  it.each(table)('%s, %s', async (answer, when) => {
    host(async () => {
      if (when === 'a line before the answer') line('other');
      if (answer === 'timed out') throw Object.assign(new Error('timed out'), { outcomeUnknown: true });
      return { status: answer === 'taken' ? 'sent' : 'failed' };
    });
    const send = { ...base };
    const out = await sendToNative(send);
    if (out.status === 'failed') retainFailedOutgoing(send, out);
    if (when === 'a line after the answer') line('other');
    const waiting = mine().filter((e) => (e as { pending?: boolean }).pending);
    const notes = waiting.map((e) => (e as { sendNote?: string }).sendNote);
    if (answer === 'refused') expect(notes).toEqual(['not-sent']);
    // (a line that comes after the bubble is taken as its own, as every echo is)
    else if (answer === 'timed out') expect(notes).toEqual(when === 'a line after the answer' ? [] : ['unsure']);
    else expect(waiting).toHaveLength(when === 'no line' ? 1 : 0);
    expect(mine().some((e) => (e as { message: { content: string } }).message.content === 'two')).toBe(true);
  });
});
