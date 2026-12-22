// A message stopped before any reply, moved to another device (Destin: shown where and how the old device showed it). Claude Code writes no mark for this stop, and the old device draws none either: the app ends the turn
// (claude-queue-runtime settleStop -> 'stop-confirmed') with no assistant turn to carry "Interrupted". This pins that the two screens are the same, so nothing needs adding to the file, the seal or the control log.
// The lines are the shapes real Claude Code 2.1.354 wrote and, on the next message, added after resuming such a file (test-conpty/probe-resume-endings.mjs).
import { describe, expect, it } from 'vitest';
import { parseTranscriptLine } from '../src/main/transcript-watcher';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatAction, ChatState } from '../src/renderer/state/chat-types';

const S = 's1';
const line = (o: Record<string, unknown>): string => JSON.stringify({ sessionId: S, timestamp: '2026-12-21T10:00:00.000Z', isSidechain: false, ...o });
const asked = (uuid: string, parentUuid: string | null, content: string): string => line({ type: 'user', uuid, parentUuid, promptId: `p-${uuid}`, message: { role: 'user', content } });
const reply = (uuid: string, parentUuid: string, text: string, model = 'claude-haiku-5-5', stop = 'end_turn'): string =>
  line({ type: 'assistant', uuid, parentUuid, message: { id: `m-${uuid}`, role: 'assistant', model, stop_reason: stop, content: [{ type: 'text', text }] } });
const FILE = [asked('u1', null, 'first'), reply('a1', 'u1', 'answer one'), asked('u2', 'a1', 'write a long essay')];
/** What Claude Code adds when the person sends the next message after resuming: its own placeholder reply first, then the message. */
const NEXT = [reply('p1', 'u2', 'No response requested.', '<synthetic>', 'stop_sequence'), asked('u3', 'p1', 'next')];

const apply = (state: ChatState, actions: ChatAction[]): ChatState => actions.reduce(chatReducer, state);
const read = (state: ChatState, lines: string[]): ChatState => lines.reduce((s, l) => apply(s, parseTranscriptLine(l, S).flatMap((e) => eventToAction(e as never, { live: true } as never))), state);
/** What is drawn: each message, and each reply with the label under it. */
const drawn = (state: ChatState): string[] => { const s = state.get(S)!; return s.timeline.map((e) => (e.kind === 'assistant-turn' ? `reply(${s.assistantTurns.get(e.turnId)?.stopReason})` : e.kind === 'user' ? `message:${e.message.content}` : e.kind)); };
const fresh = (): ChatState => chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S });

describe('a message stopped before any reply looks the same after a move', () => {
  it('old device (live Stop) and new device (file read, then the next message) draw the same thing: no "Interrupted" anywhere', () => {
    // old device: the lines arrive, then the app confirms the Stop for that message
    let old = read(fresh(), FILE);
    old = chatReducer(old, { type: 'DIRECT_STOP_CONFIRMED', sessionId: S, uuid: 'early-1', userUuid: 'u2', timestamp: 2 });
    expect(old.get(S)!.isThinking).toBe(false);
    // new device: the same lines read from the placed file
    const moved = read(fresh(), FILE);
    expect(drawn(moved)).toEqual(drawn(old));
    expect(drawn(moved).at(-1)).toBe('message:write a long essay');
    // and when the next message is sent there, Claude Code's placeholder must not mark the earlier reply
    const after = read(moved, NEXT);
    expect(drawn(after)).toEqual([...drawn(old), 'message:next']);
    expect(drawn(after).join()).not.toContain('interrupted');
  });
  // the way a resumed chat is really filled: one page of history. Nothing is left "working".
  it('the history page a resumed chat opens with draws the same, and is not left working', () => {
    const events = FILE.flatMap((l) => parseTranscriptLine(l, S, undefined, 'recorded'));
    const page = chatReducer(fresh(), { type: 'HISTORY_PAGE_LOADED', sessionId: S, events, hasMore: false, cursor: null, reconcileInterrupted: true } as unknown as ChatAction);
    expect(drawn(page)).toEqual(drawn(read(fresh(), FILE)));
    expect(page.get(S)!.isThinking).toBe(false);
  });
});
