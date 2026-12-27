// A chat moved there and back shows the same dividers in the same places on every device: on one that was showing
// the chat when it moved (it reads the history again over what is on screen) and on one that opens it afterwards.
import { describe, expect, it } from 'vitest';
import { withMoveMarks } from '../src/main/move-marks-page';
import { emptyTurnUsageTally, parseTranscriptLine } from '../src/main/transcript-watcher';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { createSessionChatState } from '../src/renderer/state/chat-types';
import { projectTimeline } from '../src/renderer/state/timeline-presentation';
import type { TranscriptEvent } from '../src/shared/types';

const S = 's';
const at = (s: number) => new Date(Date.UTC(2026, 11, 26, 21, 15, s)).toISOString();
const ask = (s: number, text: string) => ({ type: 'user', uuid: `u${s}`, promptId: `p${s}`, timestamp: at(s), message: { role: 'user', content: text } });
const reply = (s: number, text: string) => ({ type: 'assistant', uuid: `a${s}`, timestamp: at(s), message: { id: `m${s}`, role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
function parse(lines: object[]): TranscriptEvent[] {
  const tally = emptyTurnUsageTally();
  return lines.flatMap((l) => parseTranscriptLine(JSON.stringify(l), S, tally, 'recorded')) as TranscriptEvent[];
}
const mark = (id: string, s: number, afterUuid: string, words: string) => ({ id, timestamp: Date.parse(at(s)), afterUuid, words });
type State = Map<string, ReturnType<typeof createSessionChatState>>;
const load = (state: State, events: TranscriptEvent[]) => chatReducer(state, { type: 'HISTORY_PAGE_LOADED', sessionId: S, events, hasMore: false, cursor: null } as any) as State;
const fresh = (): State => new Map([[S, createSessionChatState()]]);
// the rows the chat draws (timeline-presentation.ts)
function shown(state: State): string[] {
  const s = projectTimeline(state.get(S)!.timeline, state.get(S)!.assistantTurns);
  return s.timeline.flatMap((e) => {
    if (e.kind === 'user') return [e.message.content];
    if (e.kind === 'system-marker') return [`— ${e.marker.label}`];
    if (e.kind !== 'assistant-turn') return [];
    return s.assistantTurns.get(e.turnId)!.segments.flatMap((g) => (g.type === 'text' ? [g.content] : []));
  });
}

const BEFORE = [ask(1, 'ALPHA?'), reply(2, 'ALPHA'), ask(3, 'DELTA?'), reply(4, 'no sign-in')];
const AFTER = [ask(6, 'ECHO?'), reply(7, 'ECHO')];
const there = mark('m1', 3, 'a2', 'Moved to Desktop');
const back = mark('m2', 5, 'a4', 'Moved to Laptop');
const EXPECTED = ['ALPHA?', 'ALPHA', '— Moved to Desktop', 'DELTA?', 'no sign-in', '— Moved to Laptop', 'ECHO?', 'ECHO'];
const whole = () => withMoveMarks(parse([...BEFORE, ...AFTER]), [there, back], S);

describe('the dividers of a chat that moved there and back', () => {
  it('after reopening', () => {
    expect(shown(load(fresh(), whole()))).toEqual(EXPECTED);
  });

  it('on the screen that was showing it when it came back, which reads the history again', () => {
    const onScreen = load(fresh(), withMoveMarks(parse(BEFORE), [there], S));
    const again = load(onScreen, withMoveMarks(parse(BEFORE), [there, back], S));
    expect(shown(again)).toEqual(EXPECTED.slice(0, 6));
    // and once more: nothing is drawn twice
    expect(shown(load(again, withMoveMarks(parse(BEFORE), [there, back], S)))).toEqual(EXPECTED.slice(0, 6));
  });

  it('two moves with nothing said between them stay in order', () => {
    const marks = [mark('m1', 3, 'a2', 'Moved to Desktop'), mark('m2', 5, 'a2', 'Moved to Laptop')];
    const onScreen = load(fresh(), parse(BEFORE.slice(0, 2)));
    expect(shown(load(onScreen, withMoveMarks(parse(BEFORE.slice(0, 2)), marks, S)))).toEqual(['ALPHA?', 'ALPHA', '— Moved to Desktop', '— Moved to Laptop']);
  });

  it('on the device that takes the chat: its own first read lands before the watched view is carried onto the new tab', () => {
    const watched = load(new Map([['watched', createSessionChatState()]]), []);
    const viewed = chatReducer(watched, { type: 'HISTORY_PAGE_LOADED', sessionId: 'watched', events: parse(BEFORE).map((e) => ({ ...e, sessionId: 'watched' })), hasMore: false, cursor: null } as any) as State;
    const read = load(viewed, withMoveMarks(parse(BEFORE), [there, back], S));
    const taken = chatReducer(read, { type: 'SESSION_STATE_MOVE', from: 'watched', to: S, keep: true } as any) as State;
    expect(shown(taken)).toEqual(EXPECTED.slice(0, 6));
  });

  it('a new tab with nothing read yet shows the watched view at once', () => {
    const viewed = load(fresh(), parse(BEFORE));
    const taken = chatReducer(viewed, { type: 'SESSION_STATE_MOVE', from: S, to: 'new', keep: true } as any) as State;
    expect(taken.get('new')).toBe(taken.get(S));
  });
});
