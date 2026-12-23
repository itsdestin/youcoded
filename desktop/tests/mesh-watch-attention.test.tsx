// @vitest-environment jsdom
// Sounds and attention for a chat another device runs (watching deck W-13: full parity): a finished reply and a waiting question reach THIS device's own attention logic exactly as a local chat's do, once.
// WHY these pieces: App's "ready" chime fires on one true -> false change of a chat's `isThinking` in the chat store, and the red "needs you" sound fires when a chat's colour turns red (useAttentionSound).
// A watched chat is fed to the SAME reducer by the same events (mesh-remote-chats.ts), so the proofs are on those two inputs. There is no "chat is focused" rule in this app's chimes today (a local chat that is on screen
// chimes too), so a watched chat on screen chimes like one; nothing here adds a rule a local chat does not have.
import { describe, expect, it } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatAction, ChatState } from '../src/renderer/state/chat-types';

const SID = 'watched-1';
const thinking = (s: ChatState): boolean => !!s.get(SID)!.isThinking;
/** Times the chat went from thinking to not thinking, looked at the way App's chime effect looks: once per BATCH of actions (a replay or refill arrives as one batch, so its inner toggles are never seen). */
function readyChimes(batches: ChatAction[][], start: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID })): { chimes: number; end: ChatState } {
  let st = start; let chimes = 0; let was: boolean | undefined = st.has(SID) ? thinking(st) : undefined;
  for (const batch of batches) {
    for (const a of batch) st = chatReducer(st, a);
    const now = thinking(st);
    if (was === true && !now) chimes++;
    was = now;
  }
  return { chimes, end: st };
}
const user = (text: string, uuid: string, t: number): ChatAction => ({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SID, uuid, text, timestamp: t } as ChatAction);
const reply = (text: string, uuid: string, t: number): ChatAction => ({ type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SID, uuid, text, timestamp: t } as ChatAction);
const done = (uuid: string, t: number): ChatAction => ({ type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SID, uuid, timestamp: t } as ChatAction);

describe('a finished reply in a chat another device runs', () => {
  it('chimes exactly once, when the reply ends', () => {
    const { chimes } = readyChimes([[user('hello', 'u1', 1)], [reply('hi there', 'a1', 2)], [done('t1', 3)]]);
    expect(chimes).toBe(1);
  });
  it('two replies in a row chime twice, once each, and a repeated end of the same turn adds none', () => {
    const { chimes } = readyChimes([[user('one', 'u1', 1)], [reply('a', 'a1', 2)], [done('t1', 3)], [done('t1', 3)], [user('two', 'u2', 4)], [reply('b', 'a2', 5)], [done('t2', 6)]]);
    expect(chimes).toBe(2);
  });
  it('a full re-fill of an already finished chat (a refill after the host came back, or after a /clear move) does not chime', () => {
    const first = readyChimes([[user('hello', 'u1', 1)], [reply('hi', 'a1', 2)], [done('t1', 3)]]);
    const refilled = readyChimes([[{ type: 'SESSION_FILL_RESET', sessionId: SID } as ChatAction, user('hello', 'u1', 1), reply('hi', 'a1', 2), done('t1', 3)]], first.end);
    expect(refilled.chimes).toBe(0);
  });
});

describe('a waiting question in a chat another device runs', () => {
  it('turns the chat red once, through the same hook a local chat uses', async () => {
    const { renderHook } = await import('@testing-library/react');
    const played: string[] = [];
    const { vi } = await import('vitest');
    vi.resetModules(); vi.doMock('../src/renderer/utils/sounds', () => ({ playSound: (c: string) => { played.push(c); } }));
    const { useAttentionSound } = await import('../src/renderer/hooks/useAttentionSound');
    const sessions = [{ id: SID }];
    const { rerender } = renderHook(({ s }) => useAttentionSound(sessions, s, false, null), { initialProps: { s: new Map([[SID, 'green']]) } });
    rerender({ s: new Map([[SID, 'red']]) });
    rerender({ s: new Map([[SID, 'red']]) });          // the same colour again: no second sound
    expect(played).toEqual(['attention']);
  });
});
