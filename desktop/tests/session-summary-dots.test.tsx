// @vitest-environment jsdom
// The dot a phone draws for a conversation it does NOT watch (from the computer's summary) equals the dot the computer draws for it
// (from the conversation's own events), after every step of a scripted session (one-core R5-3).
//
// WHY this is the gate: a phone that watches three conversations draws the other dots from `session:summary` alone. That is only safe
// if the summary reaches the SAME colour the computer's chat state reaches, in every state the strip can show: red (a question waiting,
// a parked turn, an error), amber (may be stuck, may need input), green (working), blue (finished while you were elsewhere), gray.
// The computer side here is the REAL `useSessionAttention` over the REAL chat reducer; the phone side is the REAL session record's
// summary through `statusFromSummary`. Neither is told the answer.
import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import { useSessionAttention, statusFromSummary, mergeSummaryStatuses, withFailureDots } from '../src/renderer/hooks/useSessionAttention';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { SessionRecords } from '../src/main/session-record';
import { ReplyAttention } from '../src/main/reply-attention';
import { ev } from './helpers/transcript-events';
import type { ChatAction } from '../src/renderer/state/chat-types';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import type { SessionStatusColor } from '../src/renderer/components/StatusDot';

const S = 's1';
/** The computer's record with its real judge of what is unseen; `watching` is the conversation somebody has in front. */
async function recordsWatching(watching: string | null) {
  const records = new SessionRecords({ now: () => 20 });
  const replies = new ReplyAttention({
    conversationOf: (id) => id, reevaluate: (id) => records.reevaluate(id), sessionIds: () => records.sessionIds(),
    screenShowing: () => true, buddySession: () => null, chime: () => {}, load: async () => ({}), save: () => {}, now: () => 20,
  });
  records.setReplyJudge(replies);
  await replies.start();
  replies.report('desktop', 1, { sessionId: watching, front: true, input: true });
  return records;
}
let n = 0;
const at = (ts: number) => ({ timestamp: ts, uuid: `d${++n}`, sessionId: S });
const hook = (type: string, id: string, extra: Record<string, unknown> = {}, over: Record<string, unknown> = {}): HookEvent =>
  ({ type, sessionId: S, payload: { _requestId: id, ...extra }, timestamp: 1, ...over } as unknown as HookEvent);

type Step =
  | { label: string; t: TranscriptEvent }
  | { label: string; hook: HookEvent }
  | { label: string; media: import('../src/shared/media-types').MediaAskFact | null }
  /** The computer's attention classifier changed its mind: the window dispatches it AND relays it (remote:attention-changed). */
  | { label: string; relay: string }
  /** The process exited: the window dispatches it and relays it. */
  | { label: string; died: true };

const script: Step[] = [
  { label: 'user sends', t: ev('user-message', { text: 'go' }, at(1)) },
  { label: 'text streams', t: ev('assistant-text', { text: 'ok', partId: 'p', model: 'm' }, at(2)) },
  { label: 'stall warning', t: ev('assistant-thinking', { stallWarning: { retryInMs: 5000, willRetry: true } }, at(3)) },
  { label: 'stalled', t: ev('assistant-thinking', { stalled: true }, at(4)) },
  { label: 'activity resumes', t: ev('assistant-thinking', {}, at(5)) },
  { label: 'tool starts', t: ev('tool-use', { toolUseId: 't1', toolName: 'Bash', toolInput: { command: 'ls' } }, at(6)) },
  { label: 'ask raised', hook: hook('PermissionRequest', 'r1', { tool_name: 'Bash', tool_input: { command: 'ls' } }) },
  { label: 'ask answered', hook: hook('PermissionResolved', 'r1') },
  { label: 'a second ask raised', hook: hook('PermissionRequest', 'r2', { tool_name: 'Bash', tool_input: { command: 'rm x' } }) },
  { label: 'a second ask timed out', hook: hook('PermissionExpired', 'r2', { _reason: 'app-timeout' }) },
  { label: 'password ask raised on the tool', hook: hook('PasswordRequest', 'pw1', { toolUseId: 't1', command: 'sudo ls' }) },
  { label: 'password ask answered', hook: hook('PasswordResolved', 'pw1') },
  { label: 'a helper (Task card) starts', t: ev('tool-use', { toolUseId: 'task-1', toolName: 'Task', toolInput: { description: 'x' } }, at(6)) },
  { label: 'a helper raises an ask', hook: hook('PermissionRequest', 'h1', { tool_name: 'Bash', tool_input: { command: 'rm y' }, specialist: { childId: 'c1', agentType: 'x', title: 'X', parentToolCallId: 'task-1' } }) },
  { label: 'the helper ask is answered', hook: hook('PermissionResolved', 'h1') },
  // The media money card (card 267, rule R-5): red while it waits, on both screens, though no tool is waiting for approval.
  { label: 'media money card shown', media: { id: 'm1', kind: 'approve', media: 'picture', prompt: 'a fox', at: 1 } },
  { label: 'media money card answered', media: null },
  // A notice stops nothing (the assistant already carried on), so it must not turn the chat red.
  { label: 'media notice shown', media: { id: 'm2', kind: 'no-provider', media: 'picture', prompt: 'a fox', at: 2 } },
  { label: 'media notice closed', media: null },
  { label: 'classifier: waiting for input', relay: 'awaiting-input' },
  { label: 'classifier: shell idle', relay: 'shell-idle' },
  { label: 'classifier: stuck', relay: 'stuck' },
  { label: 'classifier: ok again', relay: 'ok' },
  { label: 'tool result', t: ev('tool-result', { toolUseId: 't1', toolResult: 'ok', isError: false }, at(7)) },
  { label: 'turn completes', t: ev('turn-complete', { stopReason: 'end_turn' }, at(8)) },
  { label: 'a new turn', t: ev('user-message', { text: 'again' }, at(9)) },
  { label: 'provider error', t: ev('session-error', { text: 'boom' }, at(10)) },
  { label: 'user retries', t: ev('user-message', { text: 'retry' }, at(11)) },
  { label: 'user presses stop', t: ev('user-interrupt', {}, at(12)) },
  { label: 'a third turn', t: ev('user-message', { text: 'once more' }, at(13)) },
  { label: 'process dies mid-turn', died: true },
];

describe('the dot a phone draws from the summary equals the dot the computer draws from the events', () => {
  for (const mode of ['an unseen conversation (blue when it finishes)', 'a conversation being watched (gray when it finishes)'] as const) {
    it(`${mode}: after every step`, async () => {
      const unseen = mode.startsWith('an unseen');
      const { wrapper, store } = makeStoreWrapper([S]);
      const records = await recordsWatching(unseen ? 'other' : S);
      records.begin(S);
      // The computer's own window, with the conversation owned by it but another one on screen.
      const { result, rerender } = renderHook(() => useSessionAttention([{ id: S }, { id: 'other' }], records.summaries()), { wrapper });
      const rows: string[] = [];
      const colours = new Set<SessionStatusColor>();

      const check = (label: string) => {
        rerender();
        const computer = result.current.get(S)!.status;
        const summary = records.summary(S)!;
        const phone = statusFromSummary(summary);
        rows.push(`${label}: computer=${computer} phone=${phone}`);
        colours.add(computer);
        expect(phone, `after "${label}"`).toBe(computer);
      };

      check('before anything');
      for (const step of script) {
        if ('t' in step) {
          records.note(S, 'transcript:event', step.t);
          act(() => { for (const a of eventToAction(step.t, { live: true })) store.dispatch(a); });
        } else if ('hook' in step) {
          records.note(S, 'hook:event', step.hook);
          const a = hookEventToAction(step.hook);
          if (a) act(() => store.dispatch(a));
        } else if ('media' in step) {
          records.note(S, 'session:live', { sessionId: S, kind: 'media-ask', ask: step.media });
          act(() => store.dispatch({ type: 'MEDIA_ASK_CHANGED', sessionId: S, ask: step.media } as ChatAction));
          if (step.media?.kind === 'approve') expect(result.current.get(S)).toMatchObject({ status: 'red', awaitingApproval: true });
          if (step.media?.kind === 'no-provider') expect(result.current.get(S)?.awaitingApproval).toBe(false);
        } else if ('relay' in step) {
          act(() => store.dispatch({ type: 'ATTENTION_STATE_CHANGED', sessionId: S, state: step.relay } as ChatAction));
          records.noteReportedAttention(S, step.relay);
        } else {
          act(() => store.dispatch({ type: 'SESSION_PROCESS_EXITED', sessionId: S, exitCode: 1 } as ChatAction));
          records.noteReportedAttention(S, 'session-died');
        }
        check(step.label);
      }
      // The agreement is not two constants: every colour the strip can show was reached on the way.
      for (const c of ['red', 'amber', 'green', 'gray'] as const) expect(colours.has(c), `never reached ${c}:\n${rows.join('\n')}`).toBe(true);
      if (unseen) expect(colours.has('blue'), `never reached blue:\n${rows.join('\n')}`).toBe(true);
    });
  }

  it('a conversation the phone never received a single event for still gets its colour, blue included', async () => {
    const records = await recordsWatching('near');
    records.begin('far');
    records.note('far', 'transcript:event', ev('user-message', { text: 'go' }, { sessionId: 'far', timestamp: 1, uuid: 'f1' }));
    const summaries = records.summaries();
    const sessionIds = ['near', 'far'];
    const base = new Map<string, SessionStatusColor>([['near', 'gray'], ['far', 'gray']]);
    expect(mergeSummaryStatuses({ base, sessionIds, summaries }).get('far')).toBe('green');
    records.note('far', 'transcript:event', ev('turn-complete', { stopReason: 'end_turn' }, { sessionId: 'far', timestamp: 2, uuid: 'f2' }));
    const done = records.summaries();
    expect(mergeSummaryStatuses({ base, sessionIds, summaries: done }).get('far')).toBe('blue');
    // a conversation the summary does not mention keeps what this screen derived for it; and with no summaries at all nothing changes
    expect(mergeSummaryStatuses({ base: new Map([['near', 'amber']]), sessionIds, summaries: done }).get('near')).toBe('amber');
    expect(mergeSummaryStatuses({ base, sessionIds, summaries: null })).toBe(base);
  });
});

describe('a conversation resumed from disk (history loaded as a page, no live event yet)', () => {
  // WHY gray: opening an old conversation is not a reply arriving. It used to turn blue the moment you looked away from it.
  it('is gray on both until a new reply lands', async () => {
    const { wrapper, store } = makeStoreWrapper(['old']);
    const records = await recordsWatching('other');
    records.begin('old');
    const { result, rerender } = renderHook(() => useSessionAttention([{ id: 'old' }, { id: 'other' }], records.summaries()), { wrapper });
    // the computer's chat: a page of history lands
    const page = [ev('user-message', { text: 'earlier' }, { sessionId: 'old', timestamp: 1, uuid: 'p1' })];
    act(() => { store.dispatch({ type: 'HISTORY_PAGE_LOADED', sessionId: 'old', events: page, cursor: null, hasMore: false } as ChatAction); });
    // the computer's record learns it the way session:open tells it
    records.noteHistory('old');
    rerender();
    expect(result.current.get('old')!.status).toBe('gray');
    expect(statusFromSummary(records.summary('old')!)).toBe('gray');
  });
});

describe('a failure you have not seen is an amber dot on that chat', () => {
  const base = () => new Map<string, SessionStatusColor>([['a', 'gray'], ['b', 'blue'], ['c', 'green'], ['d', 'red']]);
  it.each([['gray'], ['blue'], ['green']] as const)('turns a %s chat amber', (was) => {
    const m = new Map<string, SessionStatusColor>([['x', was]]);
    expect(withFailureDots(m, new Set(['x'])).get('x')).toBe('amber');
  });
  it('leaves every other chat alone, ignores a chat this window does not list, and hands back the same map when nothing changes', () => {
    const m = base();
    const out = withFailureDots(m, new Set(['a', 'gone']));
    expect([...out]).toEqual([['a', 'amber'], ['b', 'blue'], ['c', 'green'], ['d', 'red']]);
    expect(m.get('a')).toBe('gray');                              // the input is never edited
    expect(withFailureDots(m, new Set())).toBe(m);
    expect(withFailureDots(m, new Set(['d']))).toBe(m);           // already red
  });
  it('works after the phone merge AND on the computer\'s own window, where there are no summaries to merge', () => {
    const b = new Map<string, SessionStatusColor>([['a', 'gray']]);
    const noSummaries = mergeSummaryStatuses({ base: b, sessionIds: ['a'], summaries: null });
    expect(withFailureDots(noSummaries, new Set(['a'])).get('a')).toBe('amber');
  });
});

describe('a computer from before failures were tracked', () => {
  const failed = { working: false, awaitingCount: 0, attention: 'error', hasHistory: true, queuedCount: 0, started: true };
  it('a failed reply is amber there, and on a newer one only until it was seen', () => {
    expect(statusFromSummary(failed)).toBe('amber');
    expect(statusFromSummary({ ...failed, alerts: 0, failed: true })).toBe('amber');
    expect(statusFromSummary({ ...failed, alerts: 0 })).toBe('gray');
  });
});
