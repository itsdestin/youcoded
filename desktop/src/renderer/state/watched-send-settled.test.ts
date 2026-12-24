// @vitest-environment jsdom
// A message sent into a chat another device runs. Its recorded line and the send's answer are two messages over the network and come in any order; the
// answer may never come, and the computer asked later may not know. In every order the words stay on screen, once, with a note that is true.
import { describe, it, expect, beforeEach } from 'vitest';
import { sendToNative, retainFailedOutgoing } from './submit-outgoing';
import { reconcileSends, applySendCheck } from './send-reconcile';
import { chatReducer } from './chat-reducer';
import { dueStaleSends } from './stale-sends';
import { eventToAction } from './transcript-event-actions';
import type { ChatAction, ChatState } from './chat-types';

let state: ChatState = new Map();
const dispatch = (a: ChatAction) => { state = chatReducer(state, a); };
const base = { provider: 'native' as const, sessionId: 's', ptyText: 'two', originalText: 'two', content: 'two', paths: [] as string[], dispatch };
const line = (uuid: string, sendId?: string) => eventToAction({ type: 'user-message', sessionId: 's', uuid, timestamp: Date.now(), data: { text: 'two', ...(sendId ? { sendId } : {}) } } as never, { live: true }).forEach(dispatch);
// the running computer's whole turn: the line, the reply to it, and its end
const turn = (uuid: string, sendId?: string) => {
  line(uuid, sendId);
  for (const [type, data] of [['assistant-text', { text: 'done' }], ['turn-complete', {}]] as const) eventToAction({ type, sessionId: 's', uuid: `${uuid}-${type}`, timestamp: Date.now(), data } as never, { live: true }).forEach(dispatch);
};
const thinking = () => state.get('s')!.isThinking;
const mine = () => state.get('s')!.timeline.filter((e) => e.kind === 'user') as Array<{ pending?: boolean; sendNote?: string }>;
const notes = () => mine().filter((e) => e.pending).map((e) => e.sendNote ?? '-');
const later = () => { dispatch({ type: 'SENDS_STALE', sessionId: 's', messageIds: dueStaleSends(state.get('s')!.timeline, Date.now() + 120_000), now: Date.now() + 120_000 }); };
const check = (outcome: 'received' | 'not-received' | 'unknown') => reconcileSends({
  unconfirmed: () => state.get('s')!.timeline.flatMap((e) => (e.kind === 'user' && e.pending && e.sendId ? [{ sessionId: 's', sendId: e.sendId }] : [])),
  ask: async (_s, ids) => ({ epoch: null, outcomes: Object.fromEntries(ids.map((id) => [id, outcome])) }),
  apply: applySendCheck(dispatch),
});

beforeEach(() => { state = new Map(); dispatch({ type: 'SESSION_INIT', sessionId: 's' }); });

type Answer = 'taken' | 'refused' | 'timed out';
type When = 'before' | 'after' | 'never';
type Check = 'received' | 'not-received' | 'unknown';
const rows: Array<[Answer, When, Check, boolean]> = [];
for (const answer of ['taken', 'refused', 'timed out'] as const) for (const when of ['before', 'after', 'never'] as const) {
  for (const said of ['received', 'not-received', 'unknown'] as const) for (const named of [true, false]) {
    if (answer === 'taken' && said === 'not-received') continue;   // it said it took it
    if (answer === 'refused' && said === 'received') continue;     // it did not take it
    rows.push([answer, when, said, named]);
  }
}

describe('every order of the line, the answer and the check', () => {
  it.each(rows)('answer %s, line %s, check says %s (the line names the send: %s)', async (answer, when, said, named) => {
    let id = '';
    // (a refused send has no line of its own: whatever arrives is someone else's, saying the same words)
    const arrive = () => turn('u1', named && answer !== 'refused' ? id : undefined);
    (window as any).claude = { session: {}, native: { send: async (_s: string, _t: string, _a: string[], sendId: string) => {
      id = sendId;
      if (when === 'before') arrive();
      if (answer === 'timed out') throw Object.assign(new Error('timed out'), { outcomeUnknown: true });
      return { status: answer === 'taken' ? 'sent' : 'failed' };
    } } };
    const out = await sendToNative(base);
    if (out.status === 'failed') retainFailedOutgoing(base, out);
    if (when === 'after') arrive();
    // nothing is running once the whole turn has arrived; with nothing arrived, a send not refused may still be running
    expect(thinking(), 'thinking').toBe(answer !== 'refused' && when === 'never');
    await check(said);
    later();
    if (when !== 'never') expect(thinking(), 'thinking, two minutes on').toBe(false);

    // the one case nobody can know: an unnamed line with these words came while the answer was lost, and the computer cannot say
    const guess = answer === 'timed out' && when === 'before' && !named && said !== 'received';
    const copies = answer === 'refused' ? (when === 'never' ? 1 : 2) : guess ? 2 : 1;
    expect(mine()).toHaveLength(copies);
    const want = answer === 'refused' ? [said === 'unknown' ? 'unsure' : 'not-sent']
      : when === 'after' ? [] : when === 'before' && !guess ? []
        : answer === 'taken' ? ['-'] : [said === 'received' ? '-' : said === 'not-received' ? 'not-sent' : 'unsure'];
    expect(notes()).toEqual(want);
  });
});

describe('a line that names its send', () => {
  const sent = async () => { (window as any).claude = { session: {}, native: { send: async () => ({ status: 'sent' }) } }; return sendToNative(base); };
  it('confirms that bubble and no other: the same words from another screen are a message of their own', async () => {
    const out = await sent();
    line('other', 'another-screens-id');
    expect(mine().map((e) => !!e.pending).sort()).toEqual([false, true]);
    line('u1', out.sendId);
    expect(mine().map((e) => !!e.pending)).toEqual([false, false]);
  });

  it.each(['native', 'antigravity'] as const)('a bubble drawn first (%s, a phone) that the runner took is never called "Not sure", even if its line never comes', async (provider) => {
    (window as any).claude = { session: {}, native: { send: async () => ({ status: 'sent' }) } };
    await sendToNative({ ...base, provider, instant: true });
    later();
    expect(mine()).toHaveLength(1);
    expect(mine()[0].sendNote).toBeUndefined();
  });
});

// A computer on an older release records lines that name no send; a queued Antigravity message must still leave the strip.
describe('words decide only for a line that names no send', () => {
  const row = () => { dispatch({ type: 'QUEUED_MESSAGE_ADDED', sessionId: 's', queueId: 'agy-mine', content: 'two', timestamp: 1 } as never); };
  const queued = () => state.get('s')!.queuedMessages.length;
  it.each([[undefined, 0], ['mine', 0], ['another', 1]] as const)('a line naming %s leaves %i row(s) queued', (sendId, left) => {
    row(); line('u1', sendId);
    expect(queued()).toBe(left);
  });
  it('a line naming another send confirms no bubble, even one with the same words', async () => {
    (window as any).claude = { session: {}, native: { send: async () => ({ status: 'sent' }) } };
    await sendToNative(base);
    line('u1', 'another');
    expect(mine().map((e) => !!e.pending).sort()).toEqual([false, true]);
  });
});
