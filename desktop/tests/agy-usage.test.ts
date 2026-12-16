// The Antigravity plan's limits: the real `agy usage --json` answer (fixtures/agy/usage.json, agy 1.5.32), the one shared reader, and the
// used-up sentence. An exhausted answer was never recorded: those cases lower `remaining_fraction` in the real one and say so.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyUsageReader, parseAgyUsage, USAGE_MIN_GAP_MS } from '../src/main/agy/usage';
import { agyGroupFor, agyLimitMessage, isAgyLimitMessage, type AgyUsage } from '../src/shared/agy-usage';
import { isChatGptLimitMessage } from '../src/shared/chatgpt-types';

const RAW = fs.readFileSync(path.join(__dirname, 'fixtures/agy/usage.json'), 'utf8');

describe('parseAgyUsage', () => {
  it('reads each group\'s two windows as percent USED, with the reset only when agy gave one', () => {
    expect(parseAgyUsage(RAW)).toEqual([
      { name: 'Gemini Models', models: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Orchestrator (Argon)'],
        five_hour: { utilization: 4, resets_at: '2026-12-17T02:22:19Z' }, seven_day: { utilization: 5, resets_at: '2026-12-21T01:18:24Z' } },
      { name: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'], five_hour: { utilization: 0, resets_at: '' }, seven_day: { utilization: 0, resets_at: '' } },
    ]);
  });

  it('a sliver that is left is never rounded up to used up (remaining_fraction lowered in the real answer)', () => {
    const left = (f: number) => parseAgyUsage(RAW.replace('0.9596601724624634', String(f)))![0].five_hour!.utilization;
    expect(left(0.0001)).toBe(99);
    expect(left(0)).toBe(100);
  });

  it.each(['', 'not json', '{}', '{"command":{"data":{"groups":[]}}}'])('answers null, never zeros, for %j', (text) => {
    expect(parseAgyUsage(text)).toBeNull();
  });
});

// HOW a used-up window looks has never been recorded. agy leaves empty fields out (reset_time on an untouched limit), so it may leave out a zero too.
describe('a window without its number (the field is taken out of the real answer)', () => {
  const without = (text: string | null) => {
    const raw = JSON.parse(RAW);
    delete raw.command.data.groups[0].buckets[1].remaining_fraction;
    if (text === null) delete raw.response; else raw.response = raw.response.replace('96%', text);
    return JSON.stringify(raw);
  };
  it.each([['96%', 4], ['0%', 100], ['100%', 0], ['0.4%', 99]])('takes the percentage left from the answer\'s own text: %s', (text, used) => {
    const [gemini, other] = parseAgyUsage(without(text))!;
    expect(gemini.five_hour).toEqual({ utilization: used, resets_at: '2026-12-17T02:22:19Z' });
    expect(gemini.seven_day!.utilization).toBe(5);
    expect(other.five_hour!.utilization).toBe(0);
  });
  it.each([null, 'soon'])('is unknown, never full or empty, when the text does not say either (%j), and is logged', (text) => {
    const log = vi.fn();
    const [gemini] = parseAgyUsage(without(text), log)!;
    expect(gemini.five_hour).toEqual({ utilization: null, resets_at: '2026-12-17T02:22:19Z' });
    expect(log).toHaveBeenCalledTimes(1);
    expect(agyLimitMessage({ ...gemini, seven_day: undefined }, Date.parse('2026-12-16T22:00:00Z'))).toBeNull();
  });
});

describe('which group a chat belongs to', () => {
  const usage = parseAgyUsage(RAW)!;
  it('matches agy\'s own family name, and shows nothing for a model no group lists', () => {
    expect(agyGroupFor(usage, 'Orchestrator (Carbon)')?.name).toBe('Gemini Models');
    expect(agyGroupFor(usage, 'Claude Opus 5.5')?.name).toBe('Claude and GPT models');
    expect(agyGroupFor(usage, 'Brand New Model')).toBeNull();
    expect(agyGroupFor(usage, undefined)).toBeNull();
    expect(agyGroupFor(null, 'Gemini 4 Neon')).toBeNull();
  });
});

describe('the used-up sentence', () => {
  const now = Date.parse('2026-12-17T00:00:00Z');
  const at = (five: number, week: number, resets = true): AgyUsage[number] => ({ name: 'Gemini Models', models: [],
    five_hour: { utilization: five, resets_at: resets ? new Date(2026, 11, 17, 18, 43).toISOString() : '' }, seven_day: { utilization: week, resets_at: resets ? new Date(2026, 11, 22, 9, 5).toISOString() : '' } });
  it('names the window and its reset, the weekly one first', () => {
    expect(agyLimitMessage(at(100, 50), now)).toBe("You have reached Antigravity's 5-hour limit for Gemini Models (Resets @ 6:43pm).");
    expect(agyLimitMessage(at(100, 100), now)).toBe("You have reached Antigravity's weekly limit for Gemini Models (Resets Tuesday @ 9:05am).");
  });
  it('says no time when agy gave none', () => {
    expect(agyLimitMessage(at(100, 0, false), now)).toBe("You have reached Antigravity's 5-hour limit for Gemini Models.");
  });
  it('says nothing while something is left, for an unknown group, or once the reset has passed', () => {
    expect(agyLimitMessage(at(99, 99), now)).toBeNull();
    expect(agyLimitMessage(null, now)).toBeNull();
    expect(agyLimitMessage(at(100, 0), Date.parse('2026-12-20T00:00:00Z'))).toBeNull();
  });
  it('is recognised as a plan limit, and not as ChatGPT\'s', () => {
    const text = agyLimitMessage(at(100, 0), now);
    expect(isAgyLimitMessage(text)).toBe(true);
    expect(isChatGptLimitMessage(text)).toBe(false);
    expect(isAgyLimitMessage('Antigravity reported an error: boom')).toBe(false);
  });
});

describe('AgyUsageReader', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const ok = { code: 0, stdout: RAW, stderr: '' };
  const make = (run = vi.fn(async () => ok), findAgy = async (): Promise<string | null> => '/bin/agy') => {
    const reader = new AgyUsageReader({ findAgy, run: run as never });
    const changed = vi.fn();
    reader.onChange = changed;
    return { reader, run, changed };
  };
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('runs `agy usage --json` with the chats\' own program and filtered environment', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'sk-test'); // would read another account's plan
    const { reader, run, changed } = make();
    reader.refresh();
    await settle();
    const [program, args, env] = run.mock.calls[0] as unknown as [string, string[], NodeJS.ProcessEnv];
    expect([program, args]).toEqual(['/bin/agy', ['usage', '--json']]);
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(reader.current()).toHaveLength(2);
    expect(changed).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it('however many chats ask, reads at most once a minute, and serves the ones that came early when the minute is up', async () => {
    const { reader, run } = make();
    reader.refresh(); reader.refresh(); reader.refresh();
    await settle();
    reader.refresh();
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(USAGE_MIN_GAP_MS - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(USAGE_MIN_GAP_MS * 5);
    expect(run).toHaveBeenCalledTimes(2); // nobody asked again: it never polls
  });

  it('keeps the last numbers when a read fails, and announces only a change', async () => {
    const run = vi.fn(async () => ok);
    const { reader, changed } = make(run);
    reader.refresh(); await settle();
    run.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'offline' });
    reader.refresh(); await vi.advanceTimersByTimeAsync(USAGE_MIN_GAP_MS);
    expect(reader.current()).toHaveLength(2);
    reader.refresh(); await vi.advanceTimersByTimeAsync(USAGE_MIN_GAP_MS);
    expect(run).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('does nothing without an installed agy, and survives a runner that throws', async () => {
    const none = make(undefined, async () => null);
    none.reader.refresh(); await settle();
    expect(none.run).not.toHaveBeenCalled();
    const broken = make(vi.fn(async () => { throw new Error('x'); }));
    const next = broken.reader.nextReading();
    await settle();
    expect(await next).toBeNull();
  });

  it('a sign-out during a read discards that read', async () => {
    let finish!: (v: typeof ok) => void;
    const { reader } = make(vi.fn(() => new Promise<typeof ok>((r) => { finish = r; })));
    reader.refresh(); await settle();
    reader.clear();
    finish(ok); await settle();
    expect(reader.current()).toBeNull();
  });

  it('dispose ends a read that is still running', async () => {
    let signal: AbortSignal | undefined;
    const { reader } = make(vi.fn((...a: unknown[]) => { signal = a[5] as AbortSignal; return new Promise<typeof ok>(() => undefined); }) as never);
    reader.refresh(); await settle();
    expect(signal!.aborted).toBe(false);
    reader.dispose();
    expect(signal!.aborted).toBe(true);
  });

  it('nextReading waits for a read that starts after the question; dispose answers it and cancels the waiting read', async () => {
    const { reader, run } = make();
    reader.refresh(); await settle();
    const answer = reader.nextReading();
    await vi.advanceTimersByTimeAsync(USAGE_MIN_GAP_MS);
    expect(await answer).toHaveLength(2);
    const late = reader.nextReading();
    reader.dispose();
    expect(await late).toBeNull();
    await vi.advanceTimersByTimeAsync(USAGE_MIN_GAP_MS * 2);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
