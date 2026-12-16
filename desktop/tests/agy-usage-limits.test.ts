// When the plan's limits are read, and what a failed turn says when they are used up. Real manager and host over the fake agy.
// WHAT IS NOT ON RECORD: the error agy sends when a limit is used up. The scripts use a plain JSON-RPC error, and the used-up reading is the
// real `agy usage --json` answer with one `remaining_fraction` set to 0.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AgyUsageReader } from '../src/main/agy/usage';
import { agyRigs, configOptions, err, opened, out, res, say, type Step } from './helpers/agy-manager-rig';

const RAW = fs.readFileSync(path.join(__dirname, 'fixtures/agy/usage.json'), 'utf8');
const NO_GEMINI_5H = RAW.replace('0.9596601724624634', '0');
const NOW = Date.parse('2026-12-16T22:00:00Z');
const { tmp, rig } = agyRigs();

/** A reader whose clock and timers the test owns; `answer` is what `agy usage --json` prints. */
function reader(answer: () => string) {
  let now = NOW;
  const waiting: Array<() => void> = [];
  const run = vi.fn(async () => ({ code: 0, stdout: answer(), stderr: '' }));
  const usage = new AgyUsageReader({ findAgy: async () => '/bin/agy', run, now: () => now, later: (fn) => { waiting.push(fn); return () => undefined; } });
  return { usage, run, clock: () => now, minutePasses: () => { now += 60_000; for (const fn of waiting.splice(0)) fn(); } };
}
const gemini = { configOptions: configOptions() };
const turn = (id: number, text: string): Step[] => [out('session/prompt', id), say('S', text), res(id, { stopReason: 'end_turn' })];
const errors = (r: ReturnType<typeof rig>) => r.events.filter((e) => e.type === 'session-error').map((e) => e.data.text);

describe('when the limits are read', () => {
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
