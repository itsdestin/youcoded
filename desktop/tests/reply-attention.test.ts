// Whether a finished reply turns its conversation blue, chimes, or stays green because something still runs (main/reply-attention.ts
// with the REAL session record). A fake clock drives every wait.
import { describe, it, expect } from 'vitest';
import { SessionRecords } from '../src/main/session-record';
import { ReplyAttention, IDLE_AFTER_MS, READY_GRACE_MS } from '../src/main/reply-attention';
import { SOUND_BURST_WINDOW_MS } from '../src/shared/sound-burst-window';
import { ev } from './helpers/transcript-events';
import type { RunningWorkItem } from '../src/shared/running-work';

const MIN = 60_000;

function rig(opts: { saved?: Record<string, number>; conversationOf?: (id: string) => string; load?: () => Promise<Record<string, number>> } = {}) {
  let now = 10_000_000;
  let uuid = 0;
  const timers = new Map<number, { fn: () => void; at: number }>();
  let nextTimer = 0;
  const world = { chimes: 0, saves: 0, hidden: new Set<number>(), buddy: null as string | null };
  const records = new SessionRecords({ now: () => now });
  const replies = new ReplyAttention({
    conversationOf: opts.conversationOf ?? ((id) => id),
    reevaluate: (id) => records.reevaluate(id),
    sessionIds: () => records.sessionIds(),
    screenShowing: (_door, id) => !world.hidden.has(id),
    buddySession: () => world.buddy,
    chime: () => { world.chimes++; },
    load: opts.load ?? (async () => opts.saved ?? {}),
    save: () => { world.saves++; },
    now: () => now,
    setTimer: (fn, ms) => { timers.set(++nextTimer, { fn, at: now + ms }); return nextTimer; },
    clearTimer: (h) => { timers.delete(h as number); },
  });
  records.setReplyJudge(replies);
  /** Every light a screen would have drawn, in order, one entry per change announced. */
  const lights: Record<string, string[]> = {};
  const light = (id: string) => {
    const s = records.summary(id);
    if (!s) return 'gone';
    return s.awaitingCount ? 'red' : s.attention !== 'ok' ? s.attention : s.working || s.holding ? 'green' : s.ready ? 'blue' : 'gray';
  };
  records.onSummaryChange((id) => {
    const l = (lights[id] ??= []);
    const c = light(id);
    if (l[l.length - 1] !== c) l.push(c);
  });
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
    }
    now = end;
  };
  const say = (id: string, type: any, data: any = {}, timestamp = now) => records.note(id, 'transcript:event', ev(type, data, { sessionId: id, uuid: `u${++uuid}`, timestamp }));
  const start = (id: string, timestamp?: number) => { if (!records.has(id)) records.begin(id); say(id, 'user-message', { text: 'go' }, timestamp); };
  const end = (id: string, timestamp?: number) => { say(id, 'assistant-text', { text: 'done', model: 'm' }, timestamp); say(id, 'turn-complete', {}, timestamp); };
  const live = (id: string, body: Record<string, unknown>) => records.note(id, 'session:live', { sessionId: id, ...body });
  const work = (id: string, items: Array<Partial<RunningWorkItem>>) => live(id, { kind: 'running-work', work: { items, settled: false } });
  const shell = (id: string, run: Record<string, unknown>) => records.note(id, 'native:shell-event', { sessionId: id, run: { shellId: 'x', status: 'running', startedAt: now, ...run } });
  const helper = (id: string, status: string) => records.note(id, 'specialists:event', { kind: 'run', sessionId: id, run: { childId: 'c1', status } });
  /** The person is at this computer, with this conversation in front in window 1. */
  const watch = (sessionId: string | null, screen = 1) => replies.report('desktop', screen, { sessionId, front: true, input: true });
  return { records, replies, world, lights, light, advance, say, start, end, live, work, shell, helper, watch, now: () => now };
}
const ready = async (opts?: Parameters<typeof rig>[0]) => { const r = rig(opts); await r.replies.start(); return r; };

describe('a finished reply', () => {
  it('turns blue and chimes once when nobody is looking, straight from green', async () => {
    const r = await ready();
    r.start('a'); r.end('a');
    expect(r.lights.a).toEqual(['gray', 'green', 'blue']);
    expect(r.world.chimes).toBe(1);
  });

  it('gives no light and no chime in the conversation being watched', async () => {
    const r = await ready();
    r.watch('a');
    r.start('a'); r.end('a');
    expect(r.lights.a).toEqual(['gray', 'green', 'gray']);
    expect(r.world.chimes).toBe(0);
  });

  it('stays blue when it lands three minutes after the last touch, until the next one', async () => {
    const r = await ready();
    r.watch('a');
    r.start('a');
    r.advance(IDLE_AFTER_MS + 1);
    r.end('a');
    expect(r.light('a')).toBe('blue');
    expect(r.world.chimes).toBe(1);
    r.watch('a');
    expect(r.light('a')).toBe('gray');
  });

  it('typing inside a page preview, which only main can see, counts as being there', async () => {
    const r = await ready();
    r.watch('a');
    r.advance(IDLE_AFTER_MS + 1);
    r.replies.noteComputerInput();
    r.start('a'); r.end('a');
    expect(r.light('a')).toBe('gray');
  });

  it('counts a conversation on a second window as watched while the person types in the first', async () => {
    const r = await ready();
    r.watch('b', 2);
    r.start('b');
    r.advance(IDLE_AFTER_MS - 1000);
    r.watch('a', 1);
    r.advance(2000);
    r.end('b');
    expect(r.light('b')).toBe('gray');
  });

  it('is not seen in a window that is minimised, behind, or showing something else over the chat', async () => {
    const r = await ready();
    r.watch('a');
    r.world.hidden.add(1);
    r.start('a'); r.end('a');
    expect(r.light('a')).toBe('blue');
    r.world.hidden.clear();
    r.watch(null);
    expect(r.light('a')).toBe('blue');
    r.replies.report('desktop', 1, { sessionId: 'a', front: false, input: true });
    expect(r.light('a')).toBe('blue');
  });

  it('is seen everywhere once a phone, or the open buddy, shows it', async () => {
    const r = await ready();
    r.start('a'); r.end('a');
    r.replies.report('remote', -3, { sessionId: 'a', front: true, input: true });
    expect(r.light('a')).toBe('gray');
    r.start('b'); r.end('b');
    r.watch(null);
    expect(r.light('b')).toBe('blue');
    r.world.buddy = 'b';
    r.replies.buddyChanged();
    expect(r.light('b')).toBe('gray');
  });

  it('is not seen by a phone whose app is in the background, or that has gone', async () => {
    const r = await ready();
    r.replies.report('remote', -3, { sessionId: 'a', front: true, input: true });
    r.replies.setAppForeground(false);
    r.start('a'); r.end('a');
    expect(r.light('a')).toBe('blue');
    r.world.hidden.add(-3);
    r.replies.setAppForeground(true);
    expect(r.light('a')).toBe('blue');
  });

  it('does not chime again for a second reply in a conversation already blue', async () => {
    const r = await ready();
    r.start('a'); r.end('a');
    r.advance(MIN);
    r.start('a'); r.end('a');
    expect(r.light('a')).toBe('blue');
    expect(r.world.chimes).toBe(1);
  });

  it('ends the turn twice, chimes once', async () => {
    const r = await ready();
    r.start('a'); r.end('a');
    r.advance(SOUND_BURST_WINDOW_MS + 1);
    r.say('a', 'turn-complete');
    expect(r.world.chimes).toBe(1);
  });

  it('is announced by red, not blue, when it ended in an error', async () => {
    const r = await ready();
    r.start('a');
    r.say('a', 'session-error', { message: 'x' });
    expect(r.light('a')).toBe('error');
    expect(r.world.chimes).toBe(0);
  });

  it('several finishing together share one chime; a later one gets its own', async () => {
    const r = await ready();
    for (const id of ['a', 'b', 'c']) r.start(id);
    r.end('a'); r.advance(700); r.end('b'); r.advance(700); r.end('c');
    expect(r.world.chimes).toBe(1);
    r.start('d'); r.advance(SOUND_BURST_WINDOW_MS); r.end('d');
    expect(r.world.chimes).toBe(2);
  });

  it('read back from an old file gives no light and no sound', async () => {
    const r = await ready();
    const old = r.now() - 60 * MIN;
    r.start('a', old); r.end('a', old);
    expect(r.light('a')).toBe('gray');
    expect(r.world.chimes).toBe(0);
  });
});

describe('work that is still running', () => {
  it('a helper keeps the light green and silent; two seconds after it ends the conversation turns blue', async () => {
    const r = await ready();
    r.start('a'); r.helper('a', 'running'); r.end('a');
    r.advance(30 * MIN);
    expect(r.light('a')).toBe('green');
    r.helper('a', 'completed');
    r.advance(READY_GRACE_MS - 1);
    expect(r.light('a')).toBe('green');
    r.advance(1);
    expect(r.lights.a).toEqual(['gray', 'green', 'blue']);
    expect(r.world.chimes).toBe(1);
  });

  it('the assistant picking up again inside those two seconds shows no blue', async () => {
    const r = await ready();
    r.start('a'); r.helper('a', 'running'); r.end('a');
    r.helper('a', 'completed');
    r.advance(500);
    r.say('a', 'user-message', { text: 'report', injected: 'specialist-report' });
    r.advance(MIN);
    expect(r.lights.a).toEqual(['gray', 'green']);
    r.end('a');
    expect(r.light('a')).toBe('blue');
    expect(r.world.chimes).toBe(1);
  });

  it('a command from this reply holds until its reminder; one from an earlier reply, or restored from disk, does not', async () => {
    const r = await ready();
    r.start('a'); r.advance(1000); r.shell('a', {}); r.end('a');
    expect(r.light('a')).toBe('green');
    r.shell('a', { stillRunningNoticed: true });
    r.advance(READY_GRACE_MS);
    expect(r.light('a')).toBe('blue');

    r.start('b'); r.advance(1000); r.shell('b', { startedAt: r.now() });
    const began = r.now();
    r.advance(1000); r.start('b'); r.shell('b', { startedAt: began }); r.end('b');
    expect(r.light('b')).toBe('blue');

    r.start('c'); r.shell('c', { restored: true }); r.end('c');
    expect(r.light('c')).toBe('blue');
  });

  it('a command started for the person still holds while the assistant answers a notice', async () => {
    const r = await ready();
    r.start('a'); r.advance(1000); r.shell('a', {}); r.advance(1000);
    r.say('a', 'user-message', { text: 'notice', injected: 'shell-complete' });
    r.end('a');
    expect(r.light('a')).toBe('green');
  });

  it('Claude Code: helpers hold until they end, a command only five minutes, with nothing else happening', async () => {
    const r = await ready();
    r.start('a'); r.advance(1000);
    r.work('a', [{ id: '1', kind: 'command', startedAt: r.now() }]);
    r.end('a');
    r.advance(5 * MIN - 1);
    expect(r.light('a')).toBe('green');
    r.advance(1 + READY_GRACE_MS);
    expect(r.light('a')).toBe('blue');

    r.start('b'); r.work('b', [{ id: '2', kind: 'agent', startedAt: r.now() }]); r.end('b');
    r.advance(20 * MIN);
    expect(r.light('b')).toBe('green');
    r.work('b', []);
    r.advance(READY_GRACE_MS);
    expect(r.light('b')).toBe('blue');
  });

  it('Claude Code: waits for its list after the reply, stays green meanwhile, and gives up after six seconds', async () => {
    const r = await ready();
    r.start('a'); r.records.noteStopRead('a', true); r.end('a'); // the list came first: nothing to wait for
    expect(r.light('a')).toBe('blue');

    r.start('b'); r.records.noteStopRead('b', true); r.end('b');
    r.watch('b'); r.watch(null);
    r.start('b'); r.end('b');
    expect(r.light('b')).toBe('green');
    r.work('b', [{ id: '1', kind: 'agent', startedAt: r.now() }]); // a helper started at the very end
    r.records.noteStopRead('b', true);
    r.advance(MIN);
    expect(r.light('b')).toBe('green');

    r.start('c'); r.records.noteStopRead('c', true); r.end('c');
    r.watch('c'); r.watch(null);
    r.start('c'); r.end('c');
    r.advance(5999);
    expect(r.light('c')).toBe('green');
    r.advance(1);
    expect(r.light('c')).toBe('blue');
  });

  it('Claude Code: an older version that sends no list does not wait', async () => {
    const r = await ready();
    r.start('a'); r.records.noteStopRead('a', false); r.start('a'); r.end('a');
    expect(r.light('a')).toBe('blue');
  });

  it('Claude Code: the turn a finished task starts by itself is green, then blue', async () => {
    const r = await ready();
    r.start('a'); r.work('a', [{ id: '1', kind: 'agent' }]); r.end('a');
    r.work('a', []);
    r.say('a', 'background-task', { backgroundTask: { taskIds: ['1'], status: 'completed' } });
    r.advance(20_000);
    r.say('a', 'tool-use', { toolUseId: 't', toolName: 'Bash', toolInput: {} });
    r.advance(10 * MIN); // a long tool: still working
    expect(r.lights.a).toEqual(['gray', 'green']);
    r.say('a', 'tool-result', { toolUseId: 't' });
    r.end('a');
    expect(r.light('a')).toBe('blue');
    expect(r.world.chimes).toBe(1);
  });

  it('Claude Code: a wake-up that never says it ended does not stay green for ever', async () => {
    const r = await ready();
    r.start('a'); r.end('a');
    r.watch('a'); r.watch(null);
    r.say('a', 'background-task', { backgroundTask: { taskIds: ['1'], status: 'completed' } });
    expect(r.light('a')).toBe('green');
    r.advance(MIN);
    expect(r.light('a')).toBe('gray'); // no answer came: nothing new to read, and no second chime
    expect(r.world.chimes).toBe(1);
  });

  it('Claude Code: a self-started answer may think for minutes, and chimes at its real end only', async () => {
    const r = await ready();
    r.start('a'); r.end('a');
    r.watch('a'); r.watch(null);
    r.say('a', 'background-task', { backgroundTask: { taskIds: ['1'], status: 'completed' } });
    r.say('a', 'assistant-text', { text: 'Let me look' });
    r.advance(9 * MIN);
    expect(r.light('a')).toBe('green');
    expect(r.world.chimes).toBe(1);
    r.end('a');
    expect(r.light('a')).toBe('blue');
    expect(r.world.chimes).toBe(2);
  });

  it('Claude Code: the very first reply waits for its list too', async () => {
    const r = await ready();
    r.records.begin('a'); r.records.expectStopList('a');
    r.start('a'); r.end('a');
    expect(r.light('a')).toBe('green');
    r.records.noteStopRead('a', true);
    expect(r.light('a')).toBe('blue');
  });

  it('a reply the person stopped is not a finished one', async () => {
    const r = await ready();
    r.start('a'); r.say('a', 'user-interrupt');
    expect(r.light('a')).toBe('gray');
    expect(r.world.chimes).toBe(0);
  });
});

describe('Antigravity, which has no list but reports each task', () => {
  const receipt = (r: Awaited<ReturnType<typeof ready>>, id: string, task: string, toolName: string) =>
    r.say(id, 'tool-result', { toolUseId: `call-${task}`, toolName, toolResult: '', isError: false, backgroundTaskId: task });
  const over = (r: Awaited<ReturnType<typeof ready>>, id: string, task: string) => r.say(id, 'background-task', { backgroundTask: { taskIds: [task], status: 'completed' } });

  it('a helper left running keeps the light green until its end notice, then it turns blue and chimes', async () => {
    const r = await ready();
    r.records.begin('a'); r.records.followOwnTasks('a');
    r.start('a'); receipt(r, 'a', 'h1', 'Task'); r.end('a');
    r.advance(20 * MIN);
    expect(r.light('a')).toBe('green');
    over(r, 'a', 'h1');
    r.advance(READY_GRACE_MS);
    expect(r.lights.a).toEqual(['gray', 'green', 'blue']);
    expect(r.world.chimes).toBe(1);
  });

  it('a command left running holds five minutes at most', async () => {
    const r = await ready();
    r.records.begin('a'); r.records.followOwnTasks('a');
    r.start('a'); receipt(r, 'a', 'c1', 'Bash'); r.end('a');
    r.advance(5 * MIN - 1);
    expect(r.light('a')).toBe('green');
    r.advance(1 + READY_GRACE_MS);
    expect(r.light('a')).toBe('blue');
  });

  it('Stop, or its program failing, lets go of a helper that never reported its end', async () => {
    const r = await ready();
    for (const id of ['a', 'b']) { r.records.begin(id); r.records.followOwnTasks(id); r.start(id); receipt(r, id, `h${id}`, 'Task'); }
    r.say('a', 'user-interrupt');
    expect(r.light('a')).toBe('gray');
    r.say('b', 'session-error', { message: 'x' });
    expect(r.records.summary('b')!.holding).toBe(false);
  });

  it('the same receipts in a Claude Code conversation hold nothing: its own list decides', async () => {
    const r = await ready();
    r.start('a'); receipt(r, 'a', 'h1', 'Task'); r.end('a');
    expect(r.light('a')).toBe('blue');
  });
});

describe('the saved record', () => {
  it('brings back an unseen reply after a restart, under the conversation and not the session id', async () => {
    const first = await ready({ conversationOf: () => 'conv' });
    first.start('a'); first.end('a');
    const saved = first.replies.snapshot()!.unseen;
    const second = rig({ saved, conversationOf: () => 'conv' });
    second.records.begin('new-id');
    expect(second.light('new-id')).toBe('gray');
    await second.replies.start();
    expect(second.light('new-id')).toBe('blue');
    expect(second.world.chimes).toBe(0);
    second.watch('new-id');
    expect(second.replies.snapshot()!.unseen).toEqual({});
  });

  it('keeps a reply that finished, and a look, from before the file was read', async () => {
    const r = rig({ saved: { b: 1, c: 2 } });
    r.start('a'); r.end('a');
    expect(r.replies.snapshot()).toBeNull(); // writing now would lose the file
    r.watch('b'); r.watch(null);
    await r.replies.start();
    expect(Object.keys(r.replies.snapshot()!.unseen).sort()).toEqual(['a', 'c']);
  });

  it('a missing or damaged file means everything was seen', async () => {
    const r = rig({ load: async () => { throw new Error('bad'); } });
    r.records.begin('a');
    await r.replies.start();
    expect(r.light('a')).toBe('gray');
  });
});

describe('the last message time', () => {
  it('follows the person and the assistant, not the app\'s own notices, and starts at the opening', async () => {
    const r = await ready();
    r.records.begin('a');
    const opened = r.now();
    expect(r.records.summary('a')!.lastMessageAt).toBe(opened);
    r.advance(5000); r.start('a');
    expect(r.records.summary('a')!.lastMessageAt).toBe(opened + 5000);
    r.advance(5000); r.say('a', 'user-message', { text: 'n', injected: 'shell-complete' });
    expect(r.records.summary('a')!.lastMessageAt).toBe(opened + 5000);
    r.advance(5000); r.say('a', 'assistant-text', { text: 'x' });
    expect(r.records.summary('a')!.lastMessageAt).toBe(opened + 15000);
  });

  it('read from the saved conversation is announced at once, and never beats a newer message', async () => {
    const r = await ready();
    r.records.begin('a');
    let pushes = 0;
    r.records.onSummaryChange(() => { pushes++; });
    r.records.noteLastMessageAt('a', 1234);
    expect(pushes).toBe(1);
    expect(r.records.summary('a')!.lastMessageAt).toBe(1234);
    r.start('a');
    r.records.noteLastMessageAt('a', 2000);
    expect(r.records.summary('a')!.lastMessageAt).toBe(r.now());
  });

  it('streaming a long reply announces nothing', async () => {
    const r = await ready();
    r.start('a');
    let pushes = 0;
    r.records.onSummaryChange(() => { pushes++; });
    for (let i = 0; i < 500; i++) { r.advance(10); r.say('a', 'assistant-text', { text: 'w', partId: 'p' }); }
    expect(pushes).toBe(0);
  });
});
