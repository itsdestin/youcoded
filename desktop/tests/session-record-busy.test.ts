// The record's "busy" answer, for the move check (H3 addition): working is set only once a turn's first line is folded, so a send that was taken but not yet recorded, and messages waiting behind a card, must also read as busy.
import { describe, expect, it } from 'vitest';
import { SessionRecords } from '../src/main/session-record';

const S = 's1';
const user = (n: number) => ({ sessionId: S, type: 'user-message', uuid: `u${n}`, timestamp: n, data: { text: 'hi' } });
const done = (n: number) => ({ sessionId: S, type: 'turn-complete', uuid: `t${n}`, timestamp: n, data: {} });

describe('busy()', () => {
  it('idle: nothing is running or waiting', () => {
    const r = new SessionRecords(); r.begin(S);
    expect(r.busy(S)).toEqual({ reply: false, waiting: false });
  });
  it('a send that is taken but whose line is not recorded yet counts as a reply on its way (working still false)', () => {
    const r = new SessionRecords(); r.begin(S);
    r.noteSendPending(S, 'send-1');
    expect(r.facts(S)?.working).toBe(false);
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');
    r.noteSend(S, 'send-1');                                       // accepted, still no line
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');
  });
  it('it stops counting once a turn has ended, and does not count for ever when nothing ever arrives', () => {
    const r = new SessionRecords(); r.begin(S);
    r.noteSend(S, 'send-1');
    r.note(S, 'transcript:event', user(1)); r.note(S, 'transcript:event', done(2));
    expect(r.busy(S).reply).toBe(false);
    const q = new SessionRecords(); q.begin(S);
    q.noteSend(S, 'send-2');
    expect(q.busy(S, Date.now() + 60_000).reply).toBe(false);      // a send that never produced a line is not a reply forever
  });
  it('a message the queue shows as unconfirmed keeps the chat from moving however long it is, until the person dismisses it', () => {
    const r = new SessionRecords(); r.begin(S);
    const queue = (items: unknown[]) => r.note(S, 'session:live', { sessionId: S, kind: 'queue', queue: items, paused: false, pending: { waiting: 0, delivered: items.length } });
    queue([{ queueId: 'q1', content: 'hi', timestamp: 1, status: 'uncertain' }]);
    expect(r.busy(S, Date.now() + 3_600_000)).toEqual({ reply: false, waiting: true });
    queue([]);
    expect(r.busy(S, Date.now() + 3_600_000)).toEqual({ reply: false, waiting: false });
  });
  it('a message waiting to be sent (queued behind a card or pop-up) is "waiting", whether or not anything is working', () => {
    const r = new SessionRecords(); r.begin(S);
    r.setLiveSource(() => ({ queued: ['one'] }));
    expect(r.busy(S)).toEqual({ reply: false, waiting: true });
  });
  it.each([['a built-in chat', { paused: true }], ['a Claude Code chat', { paused: true, takenBack: true, status: 'waiting' }]])('a message %s shows as not sent does not hold a move: it is on its way nowhere', (_kind, mark) => {
    const r = new SessionRecords(); r.begin(S);
    r.setLiveSource(() => ({ queued: ['q1'] }));
    r.note(S, 'session:live', { sessionId: S, kind: 'queue', queue: [{ queueId: 'q1', content: 'hi', timestamp: 1, ...mark }], pending: { waiting: 0, delivered: 0 } });
    expect(r.busy(S).waiting).toBe(false);
  });
  it('a reply being written is busy', () => {
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'transcript:event', user(1));
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');
  });
  it('a reply paused on a permission question is still busy (the turn has not ended)', () => {
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'transcript:event', user(1));
    r.note(S, 'hook:event', { type: 'PermissionRequest', sessionId: S, payload: { _requestId: 'a1', tool_name: 'Bash' }, timestamp: 2 });
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');
  });
  it('an unanswered question or pop-up blocks the move even when no turn is running; answering it frees the move', () => {
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'hook:event', { type: 'PermissionRequest', sessionId: S, payload: { _requestId: 'a1', tool_name: 'Bash' }, timestamp: 1 });
    expect(r.facts(S)?.working).toBe(false);
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');
    r.note(S, 'hook:event', { type: 'PermissionResolved', sessionId: S, payload: { _requestId: 'a1' }, timestamp: 2 });
    expect(r.busy(S).reply).toBe(false);
    const p = new SessionRecords(); p.begin(S);
    p.note(S, 'session:live', { sessionId: S, kind: 'prompt-show', promptId: 'p1', title: 'Switch model?' });
    expect(p.busy(S).reply).toBe(true);
    p.note(S, 'session:live', { sessionId: S, kind: 'prompt-dismiss', promptId: 'p1' });
    expect(p.busy(S).reply).toBe(false);
  });
});

// run 19, the 0.1 s lost message: three ways input that Claude had not yet recorded read as "nothing on its way in", so a move sealed and ended the session under it
describe('busy() sees input that is on its way in but not recorded yet (run 19)', () => {
  it('input typed straight into the terminal counts until its user line is recorded', () => {
    const r = new SessionRecords(); r.begin(S);
    r.noteInputTaken(S);
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');
    r.note(S, 'transcript:event', user(1));
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');                             // the turn it started is running
    r.note(S, 'transcript:event', done(2));
    expect(r.busy(S).reply).toBe(false);
  });
  it('a send taken just after a reply ended still counts when the PREVIOUS turn\'s end is folded AFTER it (the transcript lags the terminal)', () => {
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'transcript:event', user(1));
    r.noteSend(S, 'send-late');                                     // the person sends right as the reply finishes
    r.note(S, 'transcript:event', done(2));                         // the old turn's end line arrives late
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');                             // before: false, because the turn end looked newer than the send
    r.note(S, 'transcript:event', { ...user(3), data: { text: 'late' } });
    r.note(S, 'transcript:event', done(4));
    expect(r.busy(S).reply).toBe(false);
  });
  it('a queued send that passed its entry check but has not answered yet counts, and stops counting when it is over (even when it fails)', () => {
    const r = new SessionRecords(); r.begin(S);
    const over = r.beginSend(S);
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');
    over(); over();                                                 // ending twice is harmless
    expect(r.busy(S).reply).toBe(false);
  });
  it('input that never produces a line does not hold a move for ever', () => {
    const r = new SessionRecords(); r.begin(S);
    r.noteInputTaken(S);
    expect(r.busy(S, Date.now() + 60_000).reply).toBe(false);
  });
});

// run 19, the last gap: a message queued behind a long reply is handed to Claude just after the reply ends, and the queue hides it from its list until its line arrives
describe('busy() and the Claude Code queue (run 19)', () => {
  const queue = (waiting: number, delivered: number) => ({ sessionId: S, kind: 'queue', queue: [], pending: { waiting, delivered } });
  it('a message still waiting for its turn is "waiting" however long the reply runs, and stops when it leaves the queue', () => {
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'session:live', queue(1, 0));
    expect(r.busy(S, Date.now() + 60_000).waiting).toBe(true);     // no cap: it is the person's message, not yet sent
    r.note(S, 'session:live', queue(0, 0));
    expect(r.busy(S).waiting).toBe(false);
  });
  it('a message handed to Claude but with no line yet counts as a reply on its way in, from the hand-over (not from when it was queued), within the cap', () => {
    const r = new SessionRecords(); r.begin(S);
    r.noteSend(S, 'send-1');                                        // queued long ago: its own 10 s have run out
    r.note(S, 'transcript:event', user(1)); r.note(S, 'transcript:event', done(2));   // the reply it waited behind has ended
    expect(r.busy(S, Date.now() + 60_000).reply).toBe(false);
    r.note(S, 'session:live', queue(0, 1));                         // handed to Claude; the list is empty, the line is not there yet
    expect(r.busy(S).reply).toBe(true);
    expect(r.busyWhy(S), 'the log names what holds a move').not.toBe('');                             // before: false
    expect(r.busy(S, Date.now() + 60_000).reply).toBe(false);       // never for ever
    r.note(S, 'transcript:event', { ...user(3), data: { text: 'queued one' } });
    r.note(S, 'transcript:event', done(4));
    r.note(S, 'session:live', queue(0, 0));
    expect(r.busy(S).reply).toBe(false);
  });
});
