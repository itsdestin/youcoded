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
    r.noteSend(S, 'send-1');                                       // accepted, still no line
    expect(r.busy(S).reply).toBe(true);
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
  it('a message waiting to be sent (queued behind a card or pop-up) is "waiting", whether or not anything is working', () => {
    const r = new SessionRecords(); r.begin(S);
    r.setLiveSource(() => ({ queued: ['one'] }));
    expect(r.busy(S)).toEqual({ reply: false, waiting: true });
  });
  it('a reply being written is busy', () => {
    const r = new SessionRecords(); r.begin(S);
    r.note(S, 'transcript:event', user(1));
    expect(r.busy(S).reply).toBe(true);
  });
});
