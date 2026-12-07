// A fill starts the conversation over (SESSION_FILL_RESET) but keeps what only this screen knows: its queued rows and its own sends the
// transcript has not echoed yet (R5-2 review fix).
import { describe, it, expect } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { ev } from './helpers/transcript-events';
import { screenOf, SID } from './helpers/fill-scenarios';
import type { ChatState } from '../src/renderer/state/chat-types';

const fresh = (): ChatState => chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });
const apply = (st: ChatState, e: any): ChatState => { for (const a of eventToAction(e, { live: true })) st = chatReducer(st, a); return st; };

describe('a fill keeps this screen\'s own un-echoed send', () => {
  it('survives the reset as a pending bubble', () => {
    let st = fresh();
    st = chatReducer(st, { type: 'USER_PROMPT', sessionId: SID, content: 'hello there', timestamp: 1 } as any);
    st = chatReducer(st, { type: 'SESSION_FILL_RESET', sessionId: SID });
    expect(screenOf(st)!.timeline).toEqual(['user(pending): hello there']);
  });

  it('is confirmed (not duplicated) when the fill\'s recent past carries its echo', () => {
    let st = fresh();
    st = chatReducer(st, { type: 'USER_PROMPT', sessionId: SID, content: 'hello there', timestamp: 1 } as any);
    st = chatReducer(st, { type: 'SESSION_FILL_RESET', sessionId: SID });
    st = apply(st, ev('user-message', { text: 'hello there' }, { uuid: 'echo1', sessionId: SID, timestamp: 2 }));
    expect(screenOf(st)!.timeline).toEqual(['user: hello there']);
  });

  it('still starts everything else over', () => {
    let st = fresh();
    st = apply(st, ev('user-message', { text: 'old' }, { uuid: 'o1', sessionId: SID, timestamp: 1 }));
    st = chatReducer(st, { type: 'SESSION_FILL_RESET', sessionId: SID });
    expect(screenOf(st)!.timeline).toEqual([]);
  });
});

// A past chat continued on the phone (Destin, 2026-12-07: "the transition from resumable to active should feel pretty
// much seamless"): the restarted session takes the past tab's timeline over, and its refill does not empty the screen
// while the transcript page it is replaced by is not ready yet.
describe('a past chat taken over by its restarted session', () => {
  it('moves the timeline to the new session as it stands', () => {
    let st = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 'past:c1' });
    st = apply(st, ev('user-message', { text: 'old' }, { uuid: 'o1', sessionId: 'past:c1', timestamp: 1 }));
    st = chatReducer(st, { type: 'SESSION_STATE_MOVE', from: 'past:c1', to: SID });
    expect(st.has('past:c1')).toBe(false);
    expect(screenOf(st)!.timeline).toEqual(['user: old']);
  });

  it('keeps the history on screen until a page arrives to replace it', async () => {
    const { applyOpenReply, holdHistoryUntilPage } = await import('../src/renderer/state/session-fill');
    let st = fresh();
    st = apply(st, ev('user-message', { text: 'old' }, { uuid: 'o1', sessionId: SID, timestamp: 1 }));
    const deps = { dispatch: (a: any) => { st = chatReducer(st, a); }, flush: () => {}, play: () => {} };
    const reply = (page: any) => ({ ok: true, resume: 'page', before: [], after: [], page, facts: { working: false } }) as any;
    holdHistoryUntilPage(SID);
    applyOpenReply(deps, SID, reply(null), { acceptPage: false });
    expect(screenOf(st)!.timeline).toEqual(['user: old']);
    applyOpenReply(deps, SID, reply({ events: [ev('user-message', { text: 'fresh' }, { uuid: 'f1', sessionId: SID, timestamp: 2 })], cursor: null, hasMore: false }), { acceptPage: true });
    expect(screenOf(st)!.timeline).toEqual(['user: fresh']);
  });

  // Destin, 2026-12-07: "the thinkign spinner definitely doesn't make sense to show if the session isnt active".
  it('draws the first message without the thinking dots, and starts them when the restarted chat sends it', () => {
    let st = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 'past:c1' });
    st = chatReducer(st, { type: 'USER_PROMPT', sessionId: 'past:c1', content: 'go on', timestamp: 1, sendId: 's1', noTurn: true });
    expect(st.get('past:c1')!.isThinking).toBe(false);
    expect(st.get('past:c1')!.timeline.filter((e) => e.kind === 'user')).toHaveLength(1);
    st = chatReducer(st, { type: 'SESSION_STATE_MOVE', from: 'past:c1', to: SID });
    st = chatReducer(st, { type: 'USER_PROMPT', sessionId: SID, content: 'go on', timestamp: 2, sendId: 's1' });
    expect(st.get(SID)!.isThinking).toBe(true);
    expect(st.get(SID)!.timeline.filter((e) => e.kind === 'user')).toHaveLength(1);
  });
});
