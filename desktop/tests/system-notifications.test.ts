// Computer alerts: when one goes out, what it says, and where a click lands (main/system-notifications.ts), plus
// which turns reply-attention.ts passes on.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SystemNotifications, ALERT_BATCH_MS, alertText, type AlertSpec, type SystemNotificationsDeps } from '../src/main/system-notifications';
import { ReplyAttention, READY_GRACE_MS, type ReplyFacts } from '../src/main/reply-attention';
import { NEEDS_ANSWER_LABEL } from '../src/shared/notify-user';

type Summary = { alerts: number; awaitingCount: number; attention: string };

function setup(over: Partial<SystemNotificationsDeps> = {}) {
  const shown: (AlertSpec & { close: ReturnType<typeof vi.fn> })[] = [];
  const summaries: Record<string, Summary> = {};
  const names: Record<string, string> = { a: 'Taxes', b: 'Garden plan', c: 'Cover letter', d: 'Trip', e: 'Recipes' };
  const onScreen = new Set<string>();
  const opened: string[] = [];
  let saved: unknown;
  const alerts = new SystemNotifications({
    supported: () => true,
    show: (spec) => { const close = vi.fn(); shown.push({ ...spec, close }); return { close }; },
    load: async () => { throw new Error('no file'); },
    save: async (p) => { saved = p; },
    nameOf: (id) => names[id] ?? null,
    summary: (id) => summaries[id] ?? null,
    onScreen: (id) => onScreen.has(id),
    open: (id) => opened.push(id),
    ...over,
  });
  /** A new card halts this chat. */
  const halt = (id: string) => {
    summaries[id] = { alerts: (summaries[id]?.alerts ?? 0) + 1, awaitingCount: 1, attention: 'ok' };
    alerts.summaryChanged(id);
  };
  const answer = (id: string) => { summaries[id] = { ...summaries[id], awaitingCount: 0 }; alerts.summaryChanged(id); };
  const later = () => vi.advanceTimersByTime(ALERT_BATCH_MS);
  return { alerts, shown, summaries, onScreen, opened, halt, answer, later, saved: () => saved };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('what sets an alert off', () => {
  it('a finished reply and a new card, with the chat name and fixed words only', () => {
    const t = setup();
    t.alerts.chatEvent('a', 'reply');
    t.later();
    t.halt('b');
    t.later();
    expect(t.shown.map((s) => [s.title, s.body])).toEqual([['Taxes', 'Reply finished'], ['Garden plan', 'Waiting for you']]);
  });

  it('nothing for the chat in front of the person, and a click opens the right chat', () => {
    const t = setup();
    t.onScreen.add('a');
    t.alerts.chatEvent('a', 'reply');
    t.halt('a');
    t.later();
    expect(t.shown).toEqual([]);
    t.alerts.chatEvent('b', 'reply');
    t.later();
    t.shown[0].onClick();
    expect(t.opened).toEqual(['b']);
  });

  it('nothing when the person arrives at the chat before the alert is shown', () => {
    const t = setup();
    t.alerts.chatEvent('a', 'reply');
    t.onScreen.add('a');
    t.later();
    expect(t.shown).toEqual([]);
  });

  it('a helper, or a chat that has ended, never alerts', () => {
    const t = setup();
    t.alerts.chatEvent('helper-1', 'reply');
    t.halt('helper-1');
    t.later();
    expect(t.shown).toEqual([]);
  });

  it('one alert per card: an unchanged red chat says nothing again, a second card does', () => {
    const t = setup();
    t.halt('a');
    t.later();
    t.alerts.summaryChanged('a');
    t.later();
    expect(t.shown).toHaveLength(1);
    t.halt('a');
    t.later();
    expect(t.shown).toHaveLength(2);
    expect(t.shown[0].close).toHaveBeenCalled(); // replaced, not stacked
  });

  it('a card answered at once shows nothing; answered later takes its alert down', () => {
    const t = setup();
    t.halt('a');
    t.answer('a');
    t.later();
    expect(t.shown).toEqual([]);
    t.halt('a');
    t.later();
    t.answer('a');
    expect(t.shown[0].close).toHaveBeenCalled();
  });

  it('coming back to the chat takes its alert down', () => {
    const t = setup();
    t.alerts.chatEvent('a', 'reply');
    t.later();
    t.alerts.recheck();
    expect(t.shown[0].close).not.toHaveBeenCalled();
    t.onScreen.add('a');
    t.alerts.recheck();
    expect(t.shown[0].close).toHaveBeenCalled();
  });
});

describe('the two switches', () => {
  it('each silences only its own alert, and is saved', async () => {
    const t = setup();
    await t.alerts.set({ replyFinished: false });
    expect(t.saved()).toEqual({ replyFinished: false, waiting: true });
    t.alerts.chatEvent('a', 'reply');
    t.alerts.chatEvent('c', 'note');
    t.halt('b');
    t.later();
    expect(t.shown.map((s) => s.body)).toEqual(['Waiting for you']);
    await t.alerts.set({ replyFinished: true, waiting: false });
    t.halt('d');
    t.alerts.chatEvent('e', 'question');
    t.alerts.chatEvent('a', 'reply');
    t.later();
    expect(t.shown.map((s) => s.body)).toEqual(['Waiting for you', 'Reply finished']);
  });

  it('reads the saved switches, and a failed save leaves them as they were', async () => {
    const t = setup({ load: async () => ({ waiting: false }), save: async () => { throw new Error('disk full'); } });
    expect(await t.alerts.settings()).toEqual({ replyFinished: true, waiting: false, supported: true });
    await expect(t.alerts.set({ waiting: true })).rejects.toThrow('disk full');
    expect((await t.alerts.settings()).waiting).toBe(false);
  });
});

describe('several chats at once', () => {
  it('become one alert that opens the chat waiting on the person', () => {
    const t = setup();
    t.alerts.chatEvent('a', 'reply');
    t.halt('b');
    t.alerts.chatEvent('c', 'reply');
    t.alerts.chatEvent('d', 'reply');
    t.later();
    expect(t.shown).toHaveLength(1);
    expect([t.shown[0].title, t.shown[0].body]).toEqual(['4 chats have news', 'Taxes, Garden plan, Cover letter and 1 more']);
    t.shown[0].onClick();
    expect(t.opened).toEqual(['b']);
    // The shared alert stays until every chat in it has been dealt with.
    for (const id of ['a', 'b', 'c']) t.alerts.forget(id);
    expect(t.shown[0].close).not.toHaveBeenCalled();
    t.alerts.forget('d');
    expect(t.shown[0].close).toHaveBeenCalledTimes(1);
  });

  it('words a group by what it holds', () => {
    expect(alertText([{ name: 'A', kind: 'card' }, { name: 'B', kind: 'question' }]).title).toBe('2 chats are waiting for you');
    expect(alertText([{ name: 'A', kind: 'reply' }, { name: 'B', kind: 'reply' }]).title).toBe('2 replies finished');
    expect(alertText([{ name: 'A', kind: 'note' }]).body).toContain('Has an update for');
  });
});

describe('a computer that cannot show alerts', () => {
  it('says so, and shows nothing', async () => {
    const t = setup({ supported: () => false });
    expect((await t.alerts.settings()).supported).toBe(false);
    t.halt('a');
    t.later();
    expect(t.shown).toEqual([]);
    expect((await t.alerts.test()).ok).toBe(false);
  });

  it('passes on the system refusing the test, until an alert shows again', async () => {
    const t = setup();
    const result = t.alerts.test();
    t.shown[0].onFailed('blocked by the system');
    expect(await result).toEqual({ ok: false, error: 'blocked by the system' });
    expect((await t.alerts.settings()).failure).toBe('blocked by the system');
    t.alerts.chatEvent('a', 'reply');
    t.later();
    t.shown[1].onShown();
    expect((await t.alerts.settings()).failure).toBeUndefined();
  });

  it('takes a test nothing answers as sent', async () => {
    const t = setup();
    const result = t.alerts.test();
    vi.advanceTimersByTime(2_000);
    expect(await result).toEqual({ ok: true });
  });
});

describe('what reply-attention passes on', () => {
  const facts = (o: Partial<ReplyFacts> = {}): ReplyFacts => ({ working: false, held: false, settling: false, readable: true, ...o });
  function judge() {
    const ended: [string, string][] = [];
    const ra = new ReplyAttention({
      conversationOf: (id) => id, reevaluate: () => {}, sessionIds: () => [], screenShowing: () => true,
      buddySession: () => null, chime: () => {}, load: async () => ({}), save: () => {},
      ended: (id, kind) => ended.push([id, kind]),
    });
    return { ra, ended };
  }

  it('a reply even while the window counts as watched: whether YouCoded is in front is the alert\'s own question', () => {
    const { ra, ended } = judge();
    ra.report('desktop', 1, { sessionId: 'a', front: true, input: true });
    ra.settle('a', facts({ working: true }));
    ra.settle('a', facts());
    expect(ended).toEqual([['a', 'reply']]);
    expect(ra.screensShowing('a')).toEqual([1]);
  });

  it('nothing while helpers or background work still run', () => {
    vi.setSystemTime(0);
    const { ra, ended } = judge();
    ra.settle('a', facts({ working: true }));
    ra.settle('a', facts({ held: true }));
    expect(ended).toEqual([]);
    ra.settle('a', facts());
    vi.setSystemTime(READY_GRACE_MS + 1);
    ra.settle('a', facts());
    expect(ended).toEqual([['a', 'reply']]);
    ra.stop();
  });

  it('says when a computer window or the buddy moves to another chat, so its alert can come down', () => {
    const moved = vi.fn();
    const ra = new ReplyAttention({
      conversationOf: (id) => id, reevaluate: () => {}, sessionIds: () => [], screenShowing: () => true,
      buddySession: () => null, chime: () => {}, load: async () => ({}), save: () => {}, moved,
    });
    ra.report('desktop', 1, { sessionId: 'a', front: true, input: false });
    moved.mockClear();
    ra.report('desktop', 1, { sessionId: 'a', front: true, input: true }); // the same chat again
    ra.report('remote', -1, { sessionId: 'b', front: true, input: true }); // a phone moving is not this computer
    expect(moved).not.toHaveBeenCalled();
    ra.report('desktop', 1, { sessionId: 'b', front: true, input: false });
    ra.buddyChanged();
    expect(moved).toHaveBeenCalledTimes(2);
  });

  it('nothing for a failure or a silent mark; a question is told apart from a note', () => {
    const { ra, ended } = judge();
    ra.settle('a', facts({ readable: false, failed: true }));
    ra.notified('b', NEEDS_ANSWER_LABEL, true);
    expect(ended).toEqual([]);
    ra.notified('b', NEEDS_ANSWER_LABEL);
    ra.notified('c', 'Draft ready');
    expect(ended).toEqual([['b', 'question'], ['c', 'note']]);
  });
});
