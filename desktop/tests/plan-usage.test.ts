// How much of a plan is used: the 5-hour / 7-day figures come from Claude Code's own `rate_limits`
// status-line payload and from nowhere else.
//
// 1. Legal invariant: no shipped hook script names the credentials file, the usage endpoint or usage-fetch.js
//    (Anthropic's terms forbid third-party apps collecting that token). A source scan is the right tool: the
//    thing forbidden is the presence of the code at all.
// 2. Data contract: statusline.sh writes ~/.claude/.usage-cache.json in the shape the readers parse, converted
//    from CC's used_percentage and epoch-SECONDS resets_at. This half RUNS the shipped parser, because a regex
//    would pass just as happily on a ms/seconds mix-up.
// 3. The renderer drops windows that have already reset and carries the rest onto the usage card.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readSource } from './helpers/guard-scope';
import { pruneExpiredUsage, buildUsageSnapshot } from '../src/renderer/state/usage-snapshot';
import { emptyTotals } from '../src/renderer/state/session-totals';

const HOOK_SCRIPTS = path.resolve(__dirname, '..', 'hook-scripts');
const STATUSLINE = path.join(HOOK_SCRIPTS, 'statusline.sh');
const scriptSource = readSource(STATUSLINE);   // line endings normalised so a CRLF checkout cannot break extraction

describe('no shipped hook script touches the Claude.ai OAuth token', () => {
  it('ships no usage-fetch.js, never names the credentials, and statusline.sh no longer shells out to a fetcher', () => {
    const shipped = fs.readdirSync(HOOK_SCRIPTS).map((f) => path.join(HOOK_SCRIPTS, f)).filter((f) => fs.statSync(f).isFile());
    expect(shipped.filter((f) => path.basename(f) === 'usage-fetch.js')).toEqual([]);
    // WHY a source read: the only automated guard that no shipped script can reach the token, and shell is not an
    // ast-grep language here. Comments may mention the old names; what must not return is code that reaches it.
    for (const f of shipped) {
      const src = readSource(f);
      expect(src, f).not.toMatch(/\.credentials\.json/);
      expect(src, f).not.toMatch(/Claude Code-credentials/);
      expect(src, f).not.toMatch(/claudeAiOauth/);
      expect(src, f).not.toMatch(/Authorization.{0,20}Bearer/);
    }
    expect(scriptSource).not.toMatch(/USAGE_FETCH/);
    expect(scriptSource).not.toMatch(/toolkit_root/);
  });
});

// The inline `node -e "…"` program is the shipped code; the text between the quotes is what node receives.
function extractParser(): string {
  const marker = 'node -e "';
  const start = scriptSource.indexOf(marker);
  expect(start, 'statusline.sh no longer contains an inline `node -e "` parser').toBeGreaterThan(-1);
  const rest = scriptSource.slice(start + marker.length);
  const end = rest.indexOf('\n})"');
  expect(end, 'could not find the end of the inline parser in statusline.sh').toBeGreaterThan(-1);
  return rest.slice(0, end + 3);
}
// Field order of the \x1f-separated line the parser prints: SESSION_NAME, MODEL, REMAINING, SESSION_ID, USAGE_LINE.
const USAGE_LINE_FIELD = 4;

function envWithHome(home: string): NodeJS.ProcessEnv {
  const sep = process.platform === 'win32' ? ';' : ':';
  return { ...process.env, HOME: home, USERPROFILE: home, PATH: `${path.dirname(process.execPath)}${sep}${process.env.PATH ?? ''}` };
}
function freshHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-statusline-rl-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return home;
}
const cachePath = (home: string) => path.join(home, '.claude', '.usage-cache.json');
const readCache = (home: string): any => JSON.parse(fs.readFileSync(cachePath(home), 'utf8'));
const payload = (extra: Record<string, unknown>) => JSON.stringify({
  session_id: 'rl-session', session_name: 'Rate Limit Fixture', model: { display_name: 'Test Model' },
  context_window: { remaining_percentage: 73.4 }, ...extra,
});
function runParser(json: string, home = freshHome()): { fields: string[]; home: string } {
  const r = spawnSync(process.execPath, ['-e', extractParser()], { input: json, env: envWithHome(home), encoding: 'utf8' });
  expect(r.status, `parser exited ${r.status}: ${r.stderr}`).toBe(0);
  expect(r.stderr, 'parser logged an error').toBe('');
  return { fields: r.stdout.replace(/\r?\n$/, '').split('\x1f'), home };
}

// Reset times are relative to now so the "has this window expired?" logic meets the real clock.
const NOW_SEC = Math.floor(Date.now() / 1000);
const IN_ONE_HOUR = NOW_SEC + 3600;
const IN_THREE_DAYS = NOW_SEC + 3 * 24 * 3600;
const iso = (sec: number) => new Date(sec * 1000).toISOString();
const BOTH = { five_hour: { used_percentage: 42.4, resets_at: IN_ONE_HOUR }, seven_day: { used_percentage: 85, resets_at: IN_THREE_DAYS } };
const BOTH_CACHE = { five_hour: { utilization: 42, resets_at: iso(IN_ONE_HOUR) }, seven_day: { utilization: 85, resets_at: iso(IN_THREE_DAYS) } };

describe('statusline.sh turns Claude Code’s rate_limits into the usage cache', () => {
  it('writes both windows as `utilization` + ISO reset from epoch SECONDS, and colours each line on its own', () => {
    const { home, fields } = runParser(payload({ rate_limits: BOTH }));
    // `utilization` (rounded) is the field name StatusBar and UsageCard read. Seconds read as ms would land in 1970.
    expect(readCache(home)).toEqual(BOTH_CACHE);
    expect(Math.abs(Date.parse(readCache(home).five_hour.resets_at) - IN_ONE_HOUR * 1000)).toBeLessThan(1000);
    const line = fields[USAGE_LINE_FIELD];
    expect(line).toMatch(/5h \(42%\)/);
    expect(line).toMatch(/7d \(85%\)/);
    // 42 < 50 → green; 85 ≥ 80 → red.
    expect(line).toMatch(/\x1b\[92m5h \(42%\)/);
    expect(line).toMatch(/\x1b\[31m7d \(85%\)/);
    // The context figure shares the parser and must still come through.
    expect([fields[2], fields[3]]).toEqual(['73', 'rl-session']);
  });

  it('omits a window Claude Code did not send, and writes nothing when none came and nothing is cached', () => {
    const { home } = runParser(payload({ rate_limits: { seven_day: BOTH.seven_day } }));
    const cache = readCache(home);
    expect(cache).not.toHaveProperty('five_hour');
    expect(cache).toHaveProperty('seven_day');

    const empty = runParser(payload({}));   // before the first reply, or a login that is not Pro/Max
    expect(fs.existsSync(cachePath(empty.home))).toBe(false);
    expect(empty.fields[USAGE_LINE_FIELD]).toBe('');
  });

  it('keeps an earlier cache when rate_limits is absent, minus windows that reset, and leaves a valid one untouched', () => {
    // Nothing refreshes the cache between sessions, so yesterday's 5-hour figure would otherwise linger.
    const home = freshHome();
    fs.writeFileSync(cachePath(home), JSON.stringify({
      five_hour: { utilization: 90, resets_at: iso(NOW_SEC - 3600) },
      seven_day: { utilization: 12, resets_at: iso(IN_THREE_DAYS) },
    }));
    const { fields } = runParser(payload({}), home);
    expect(readCache(home)).toEqual({ seven_day: { utilization: 12, resets_at: iso(IN_THREE_DAYS) } });
    expect(fields[USAGE_LINE_FIELD]).not.toContain('5h (');
    expect(fields[USAGE_LINE_FIELD]).toContain('7d (12%)');

    const keep = freshHome();
    const original = JSON.stringify({ five_hour: { utilization: 30, resets_at: iso(IN_ONE_HOUR) } });
    fs.writeFileSync(cachePath(keep), original);
    const before = fs.statSync(cachePath(keep)).mtimeMs;
    runParser(payload({}), keep);
    expect(fs.readFileSync(cachePath(keep), 'utf8')).toBe(original);
    expect(fs.statSync(cachePath(keep)).mtimeMs).toBe(before);
  });
});

const hasBash = (() => { try { return spawnSync('bash', ['-c', 'exit 0']).status === 0; } catch { return false; } })();

describe.skipIf(!hasBash)('statusline.sh run whole (bash required)', () => {
  function runScript(json: string) {
    const home = freshHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-nogit-'));
    const r = spawnSync('bash', [STATUSLINE], { input: json, cwd, env: envWithHome(home), encoding: 'utf8' });
    expect(r.status, `statusline.sh exited ${r.status}: ${r.stderr}`).toBe(0);
    return { stdout: r.stdout, home };
  }

  it('prints the usage line and writes the cache from one stdin payload with a clean log, and prints none without rate_limits', () => {
    const { stdout, home } = runScript(payload({ rate_limits: BOTH }));
    expect(stdout).toMatch(/5h \(42%\)/);
    expect(stdout).toMatch(/7d \(85%\)/);
    expect(readCache(home)).toEqual(BOTH_CACHE);
    const log = path.join(home, '.claude', 'statusline.log');   // the parser logs errors here; a clean run leaves none
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').toBe('');

    const none = runScript(payload({}));
    expect(none.stdout).not.toMatch(/5h \(|7d \(/);
    expect(fs.existsSync(cachePath(none.home))).toBe(false);
  });
});

// The cache is only rewritten while a Claude Code session is live, so a window whose reset has passed must not
// be shown as if current.
describe('the renderer drops plan windows that have reset and carries the rest onto the usage card', () => {
  const NOW = Date.parse('2026-09-03T12:00:00Z');
  const win = (utilization: number, resets_at: string) => ({ utilization, resets_at });
  const turn = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
  const card = (usage: any) => buildUsageSnapshot({
    sessionId: 's1', now: NOW, stats: null, contextPercent: null, usage, isNative: true,
    session: { timeline: [{ kind: 'assistant-turn' as const, turnId: 't1' }], assistantTurns: new Map([['t1', { usage: turn }]]), totals: emptyTotals() },
  })!;

  it('keeps future windows, drops expired ones, and returns null when nothing is left or the input is no object', () => {
    const live = { five_hour: win(42, '2026-09-03T15:00:00Z') };
    expect(pruneExpiredUsage(live, NOW)).toEqual(live);
    const mixed = { five_hour: win(95, '2026-09-03T09:00:00Z'), seven_day: win(30, '2026-09-07T09:00:00Z') };
    expect(pruneExpiredUsage(mixed, NOW)).toEqual({ seven_day: mixed.seven_day });
    for (const none of [{ five_hour: win(95, '2026-09-03T09:00:00Z') }, null, undefined, {}]) expect(pruneExpiredUsage(none, NOW)).toBeNull();
    // An unparseable reset time is kept rather than guessed expired.
    const odd = { five_hour: win(10, 'garbage') };
    expect(pruneExpiredUsage(odd, NOW)).toEqual(odd);
  });

  it('ages out `other` windows (a free ChatGPT plan has one 30-day window) like the named ones, and drops broken lengths', () => {
    const u = {
      five_hour: win(42, '2026-09-03T13:00:00Z'),
      other: [{ minutes: 43200, ...win(3, '2026-10-01T12:00:00Z') }, { minutes: 120, ...win(90, '2026-09-03T09:00:00Z') }],
    };
    expect(pruneExpiredUsage(u, NOW)).toEqual({ five_hour: u.five_hour, other: [u.other[0]] });
    const expired = { minutes: 43200, ...win(3, '2026-09-03T09:00:00Z') };
    expect(pruneExpiredUsage({ five_hour: u.five_hour, other: [expired] }, NOW)).toEqual({ five_hour: u.five_hour });   // key dropped
    expect(pruneExpiredUsage({ other: [expired] }, NOW)).toBeNull();
    expect(pruneExpiredUsage({ other: [] }, NOW)).toBeNull();
    // NaN is typeof number; a window whose length did not parse once painted a chip labelled "NaNh".
    const resets = '2026-10-01T12:00:00Z';
    expect(pruneExpiredUsage({ other: [{ minutes: NaN, utilization: 12, resets_at: resets }, { minutes: 0, utilization: 12, resets_at: resets }] } as any, NOW)).toBeNull();
  });

  it('puts the subscription figures on the card in every chat, with `other` windows only when there are some', () => {
    const snap = card({ five_hour: win(42, 'A'), seven_day: win(15, 'B') });
    expect([snap.fiveHourUtilization, snap.sevenDayResetsAt]).toEqual([42, 'B']);
    expect('otherWindows' in snap).toBe(false);
    const other = [{ minutes: 43200, ...win(3, 'C') }];
    const free = card({ other });
    expect(free.otherWindows).toEqual(other);
    expect(free.fiveHourUtilization).toBeNull();
  });
});
