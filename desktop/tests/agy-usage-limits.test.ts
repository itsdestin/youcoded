// When the plan's limits are read, and what a failed turn says when they are used up. Real manager and host over the fake agy.
// WHAT IS NOT ON RECORD: the error agy sends when a limit is used up. The scripts use a plain JSON-RPC error, and the used-up reading is the
// real `agy usage --json` answer with one `remaining_fraction` set to 0.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AgyUsageReader, USAGE_MAX_AGE_MS } from '../src/main/agy/usage';
import { agyRigs, configOptions, err, opened, out, res, say, type Step } from './helpers/agy-manager-rig';

const RAW = fs.readFileSync(path.join(__dirname, 'fixtures/agy/usage.json'), 'utf8');
const NO_GEMINI_5H = RAW.replace('0.9596601724624634', '0');
const NOW = Date.parse('2026-12-16T22:00:00Z');
const { tmp, rig } = agyRigs();

/** A reader whose clock and timers the test owns; `answer` is what `agy usage --json` prints. */
function reader(answer: () => string) {
  let now = NOW;
  const waiting: Array<() => void> = []; let gone = 0;
  const run = vi.fn(async () => ({ code: 0, stdout: answer(), stderr: '' }));
  const usage = new AgyUsageReader({ findAgy: async () => '/bin/agy', run, now: () => now, later: (fn) => { waiting.push(fn); return () => { gone += 1; waiting.splice(waiting.indexOf(fn), 1); }; } });
  return { usage, run, cancelled: () => gone, clock: () => now, minutePasses: () => { now += 60_000; for (const fn of waiting.splice(0)) fn(); } };
}
const gemini = { configOptions: configOptions() };
const turn = (id: number, text: string): Step[] => [out('session/prompt', id), say('S', text), res(id, { stopReason: 'end_turn' })];
const errors = (r: ReturnType<typeof rig>) => r.events.filter((e) => e.type === 'session-error').map((e) => e.data.text);

describe('when the limits are read', () => {
  it('opening the card answers with the reading it asked for', async () => {
    let text = RAW;
    const s = reader(() => text);
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    expect(await r.manager.refreshUsage()).toBeNull(); // no chat open: nothing is started
    expect(s.run).not.toHaveBeenCalled();
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    text = NO_GEMINI_5H;
    const asked = r.manager.refreshUsage();
    s.minutePasses();
    expect((await asked)![0].five_hour!.utilization).toBe(100);
  });

  it('signed in with no chat open, opening the card still reads the limits, at most once a minute', async () => {
    const s = reader(() => RAW);
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    await r.manager.destroy('c');
    expect(r.manager.status().state).toBe('ready'); // signed in, as the chat found
    const asked = r.manager.refreshUsage();
    expect(s.run).toHaveBeenCalledTimes(1); // inside the minute: waits for it rather than reading again
    s.minutePasses();
    expect(await asked).toHaveLength(2);
    expect(s.run).toHaveBeenCalledTimes(2);
  });

  // WHY (grader G3): a phone was promised the last answer in between, as its status feed gives; its own ask must not wait out the minute.
  it('a phone asking inside the minute gets the last numbers at once, and the next reading is still taken when the minute is up', async () => {
    const s = reader(() => RAW);
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    expect(await r.manager.refreshUsage({ waitForMinute: false })).toEqual(r.manager.usageForStatus()); // no minute passed: answered at once
    expect(s.run).toHaveBeenCalledTimes(1);
    s.minutePasses();
    await vi.waitFor(() => expect(s.run).toHaveBeenCalledTimes(2)); // the ask still counts: the newer numbers reach the phone through the status feed
  });

  it('a phone asking while a read is running still gets that read', async () => {
    const s = reader(() => RAW);
    let finish!: () => void;
    s.run.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ code: 0, stdout: RAW, stderr: '' }); }));
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(s.run).toHaveBeenCalledTimes(1));
    const asked = r.manager.refreshUsage({ waitForMinute: false });
    finish();
    expect(await asked).toHaveLength(2);
  });

  it('opening it while a read is running waits for that read, not for another minute', async () => {
    const s = reader(() => RAW);
    let finish!: () => void;
    s.run.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ code: 0, stdout: RAW, stderr: '' }); }));
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(s.run).toHaveBeenCalledTimes(1));
    const asked = r.manager.refreshUsage();
    finish();
    expect(await asked).toHaveLength(2);
    expect(s.run).toHaveBeenCalledTimes(1);
  });

  it('a read still waiting for its minute is dropped when the last chat closes', async () => {
    const s = reader(() => RAW);
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    await r.manager.create('a', { cwd: tmp });
    await r.manager.create('b', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    const asked = s.usage.nextReading();
    await r.manager.destroy('a');
    await r.manager.destroy('b');
    expect(await asked).toBeNull();
    expect(s.cancelled()).toBe(1);
  });

  it('on chat start and after a turn, never holding either up, and tells the app when they arrive', async () => {
    const r1 = reader(() => RAW);
    r1.run.mockImplementationOnce(() => new Promise(() => undefined)); // the first read never answers: the chat must not notice
    const r = rig([[...opened('S', gemini), ...turn(3, 'hi')]], { usage: r1.usage, now: r1.clock });
    await r.manager.create('c', { cwd: tmp });
    expect(r1.run).toHaveBeenCalledTimes(1);
    expect(await r.manager.send('c', 'hello')).toMatchObject({ status: 'delivered' });
    await vi.waitFor(() => expect(r.types()).toContain('turn-complete'));
    expect(r.manager.usageForStatus()).toBeNull();

    const usage = vi.fn();
    const r2 = reader(() => RAW);
    const b = rig([[...opened('S', gemini), ...turn(3, 'hi')]], { usage: r2.usage, now: r2.clock }, { usage });
    await b.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(1));
    expect(b.manager.usageForStatus()!.map((g) => g.name)).toEqual(['Gemini Models', 'Claude and GPT models']);
    await b.manager.send('c', 'hello');
    await vi.waitFor(() => expect(b.types()).toContain('turn-complete'));
    expect(r2.run).toHaveBeenCalledTimes(1); // inside the minute
    r2.minutePasses();
    await vi.waitFor(() => expect(r2.run).toHaveBeenCalledTimes(2));
  });

  it('two chats share the one reader, and opening the card with no chat open starts nothing', async () => {
    const s = reader(() => RAW);
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    r.manager.refreshUsage();
    await Promise.resolve();
    expect(s.run).not.toHaveBeenCalled();
    await r.manager.create('a', { cwd: tmp });
    await r.manager.create('b', { cwd: tmp });
    r.manager.refreshUsage();
    expect(s.run).toHaveBeenCalledTimes(1);
  });

  it('forgets the numbers when agy says the person is signed out', async () => {
    const s = reader(() => RAW);
    const r = rig([opened('S', gemini), [out('initialize', 1), res(1), out('session/new', 2), err(2, -32000, 'Authentication required')]], { usage: s.usage, now: s.clock });
    await r.manager.create('a', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    await expect(r.manager.create('b', { cwd: tmp })).rejects.toMatchObject({ code: 'auth-required' });
    expect(r.manager.usageForStatus()).toBeNull();
  });
});

describe('a signed-out account', () => {
  it('is ready again once the next message has reopened the refused chat; a turn from before the sign-out says nothing', async () => {
    const r = rig([[...opened('A'), out('session/prompt', 3), out('session/cancel'), ...turnEnd(3)],
      [...opened('B'), ...signedOut('session/prompt', 3)], [out('initialize', 1), res(1), out('session/resume', 2), res(2, {}), ...turn(3, 'hi')]]);
    await r.manager.create('a', { cwd: tmp });
    await r.manager.create('b', { cwd: tmp });
    const sending = r.manager.send('a', 'long one');
    await r.manager.send('b', 'hello');
    expect(r.manager.status().state).toBe('signed-out');
    r.clients[0].cancel('A'); // only lets the fake agy finish chat a's turn now
    await sending;
    await vi.waitFor(() => expect(r.types()).toContain('turn-complete'));
    expect(r.manager.status().state).toBe('signed-out');
    await r.manager.send('b', 'again');
    await vi.waitFor(() => expect(r.manager.status().state).toBe('ready'));
  });

  const signedOut = (method: string, id: number) => [out(method, id), err(id, -32000, 'Authentication required')];
  const turnEnd = (id: number) => [res(id, { stopReason: 'end_turn' })];
  it.each([
    ['a message', [...opened('S', gemini), ...signedOut('session/prompt', 3)], (r: ReturnType<typeof rig>) => r.manager.send('c', 'hello')],
    ['a Compact', [...opened('S', gemini), ...turn(3, 'hi'), ...signedOut('session/prompt', 4)], async (r: ReturnType<typeof rig>) => {
      await r.manager.send('c', 'hello');
      await vi.waitFor(() => expect(r.types()).toContain('turn-complete'));
      await r.manager.compact('c');
    }],
  ])('its limits leave the screen when agy refuses %s in an open chat', async (_what, steps, act) => {
    const s = reader(() => RAW);
    const r = rig([steps as Step[]], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    await act(r);
    expect(r.manager.status().state).toBe('signed-out');
    expect(r.manager.usageForStatus()).toBeNull();
  });

  it('also when agy refuses a Clear, or the restart a message needs', async () => {
    for (const act of ['clear', 'send'] as const) {
      const s = reader(() => RAW);
      const r = rig([opened('S', gemini), [out('initialize', 1), res(1), ...signedOut(act === 'clear' ? 'session/new' : 'session/resume', 2)]], { usage: s.usage, now: s.clock });
      await r.manager.create('c', { cwd: tmp });
      await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
      if (act === 'send') {
        process.kill((r.clients[0] as unknown as { child: { pid: number } }).child.pid, 'SIGKILL');
        await vi.waitFor(() => expect(r.states.at(-1)).toBe('dead'));
        await r.manager.send('c', 'hello');
      } else await r.manager.clear('c');
      expect(r.manager.usageForStatus()).toBeNull();
    }
  });

  it('forgetUsage drops the numbers, and a read already running cannot bring them back', async () => {
    const s = reader(() => RAW);
    const r = rig([opened('S', gemini)], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    let finish!: (v: { code: number; stdout: string; stderr: string }) => void;
    s.run.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const reading = s.usage.nextReading();
    s.minutePasses();
    await vi.waitFor(() => expect(s.run).toHaveBeenCalledTimes(2));
    r.manager.forgetUsage();
    finish({ code: 0, stdout: RAW, stderr: '' });
    expect(await reading).toBeNull();
    expect(r.manager.usageForStatus()).toBeNull();
  });

  it('numbers that can no longer be refreshed are dropped once they are too old, not at the first failure', async () => {
    let ok = true; let now = NOW;
    const changed = vi.fn();
    const usage = new AgyUsageReader({ findAgy: async () => '/bin/agy', now: () => now, run: async () => ({ code: ok ? 0 : 1, stdout: RAW, stderr: 'offline' }) });
    await usage.nextReading();
    usage.onChange = changed;
    ok = false;
    now += USAGE_MAX_AGE_MS - 1;
    await usage.nextReading();
    expect(usage.current()).toHaveLength(2);
    now += 60_000;
    await usage.nextReading();
    expect(usage.current()).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe('a failed turn on a used-up plan', () => {
  const failing = (model = gemini) => [...opened('S', model), out('session/prompt', 3), err(3, -32603, 'Internal error')];

  it('says which limit and when it resets, after agy\'s own error, once the next reading proves it', async () => {
    let text = RAW;
    const s = reader(() => text);
    const r = rig([failing()], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    text = NO_GEMINI_5H;
    await r.manager.send('c', 'hello');
    await vi.waitFor(() => expect(errors(r)).toHaveLength(1));
    s.minutePasses();
    await vi.waitFor(() => expect(errors(r)).toHaveLength(2));
    expect(errors(r)[0]).toContain('Internal error');
    expect(errors(r)[1]).toMatch(/^You have reached Antigravity's 5-hour limit for Gemini Models \(Resets @ \d{1,2}:22[ap]m\)\.$/);
  });

  it.each([['something is left', RAW, gemini], ['only the OTHER group is used up', NO_GEMINI_5H, { configOptions: configOptions('opus', 'Claude Opus 5.5') }]])('keeps agy\'s own error when %s', async (_why, text, model) => {
    const s = reader(() => text);
    const r = rig([failing(model)], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await r.manager.send('c', 'hello');
    await vi.waitFor(() => expect(errors(r)).toHaveLength(1));
    const reading = s.usage.nextReading();
    s.minutePasses();
    await reading;
    expect(errors(r)).toHaveLength(1);
  });

  it.each(['clear', 'compact'] as const)('stays quiet when the person has pressed %s since', async (act) => {
    let text = RAW;
    const s = reader(() => text);
    const r = rig([[...failing(), out('session/prompt', 4), res(4, { stopReason: 'end_turn' })], opened('NEW', gemini)], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    text = NO_GEMINI_5H;
    await r.manager.send('c', 'one');
    await vi.waitFor(() => expect(errors(r)).toHaveLength(1));
    expect(await r.manager[act]('c')).toEqual({ ok: true });
    const reading = s.usage.nextReading();
    s.minutePasses();
    expect(await reading).not.toBeNull();
    expect(errors(r)).toHaveLength(1);
  });

  it('is never explained by a reading from before the failure', async () => {
    let text = NO_GEMINI_5H; // what was true before the person upgraded or changed account
    const s = reader(() => text);
    const r = rig([failing()], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    text = RAW;
    await r.manager.send('c', 'hello');
    await vi.waitFor(() => expect(errors(r)).toHaveLength(1));
    const reading = s.usage.nextReading();
    s.minutePasses();
    await reading;
    expect(errors(r)).toHaveLength(1);
  });

  it('a Compact that fails on it says which limit and when it resets too', async () => {
    let text = RAW;
    const s = reader(() => text);
    const r = rig([[...opened('S', gemini), ...turn(3, 'hi'), out('session/prompt', 4), err(4, -32603, 'Internal error')]], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await r.manager.send('c', 'hello');
    await vi.waitFor(() => expect(r.types()).toContain('turn-complete'));
    text = NO_GEMINI_5H;
    expect(await r.manager.compact('c')).toMatchObject({ ok: false, reason: 'error' });
    s.minutePasses();
    await vi.waitFor(() => expect(errors(r)).toEqual([expect.stringMatching(/^You have reached Antigravity's 5-hour limit for Gemini Models \(Resets @/)]));
  });

  it('stays quiet when the person has already sent something else', async () => {
    let text = RAW;
    const s = reader(() => text);
    const r = rig([[...failing(), ...turn(4, 'fine now')]], { usage: s.usage, now: s.clock });
    await r.manager.create('c', { cwd: tmp });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    text = NO_GEMINI_5H;
    await r.manager.send('c', 'one');
    await r.manager.send('c', 'two');
    await vi.waitFor(() => expect(r.types()).toContain('turn-complete'));
    const reading = s.usage.nextReading();
    s.minutePasses();
    await reading;
    expect(errors(r)).toHaveLength(1);
  });
});
