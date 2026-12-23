// The pure half of Sign in with ChatGPT: the PKCE sign-in request, token claims, usage and model-list parsers (against
// the recorded real bodies in tests/fixtures/chatgpt, secrets stripped), the plan-limit classifier, and that the three
// thrown errors reach the person intact. Made-up tokens are hand-built, never real.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import {
  CHATGPT_CLIENT_ID, CHATGPT_AUTHORIZE_URL, CHATGPT_REDIRECT_URI, CHATGPT_SCOPE,
  CHATGPT_CODEX_BASE_URL, CHATGPT_USAGE_URL, CHATGPT_ACCOUNTS_CHECK_URL, chatGptModelsUrl,
  CHATGPT_SIGN_IN_EXPIRED_MESSAGE,
  generatePkce, generateState, buildAuthorizeUrl, exchangeBody, refreshBody, tokenExpiresAt,
  decodeJwtClaims, accountFromTokens,
  parseUsageBody, parseUsageHeaders, toChatGptUsage, windowLabel, epochToMs,
  parseModelsManifest, classifyErrorBody, limitError, expiredError, blockedError,
  type ParsedUsage,
} from '../src/main/providers/chatgpt-oauth';
import { chatGptLimitMessage, isChatGptLimitMessage, CHATGPT_UPGRADE_URL } from '../src/shared/chatgpt-types';
import { formatDayLong } from '../src/shared/time-format';
import { describeProviderError } from '../src/main/harness/harness-session';

const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'chatgpt', name), 'utf8'));
const NOW = Date.parse('2026-09-05T12:00:00.000Z');
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const countingBytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => i & 0xff);
/** A hand-built JWT with junk signature: the parser never checks it. */
const jwt = (payload: Record<string, unknown>) => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.c2ln`;
};
const AUTH = 'https://api.openai.com/auth';

describe('starting a sign-in and reading the account that comes back', () => {
  it('builds the sign-in request: verified constants, a proper PKCE challenge, and form-encoded token bodies', () => {
    expect(CHATGPT_CLIENT_ID).toBe('app_EMoamEEZ73f0CkXaXp7hrann');
    expect(CHATGPT_REDIRECT_URI).toBe('http://localhost:1455/auth/callback');
    expect(CHATGPT_SCOPE).toBe('openid profile email offline_access');
    expect(CHATGPT_CODEX_BASE_URL).toBe('https://chatgpt.com/backend-api/codex');
    expect(CHATGPT_USAGE_URL).toBe('https://chatgpt.com/backend-api/wham/usage');
    expect(CHATGPT_ACCOUNTS_CHECK_URL).toBe('https://chatgpt.com/backend-api/wham/accounts/check');
    expect(chatGptModelsUrl('1.0.0 beta/2')).toBe('https://chatgpt.com/backend-api/codex/models?client_version=1.0.0%20beta%2F2');

    const { verifier, challenge } = generatePkce(countingBytes);
    expect(verifier).toBe(Buffer.from(countingBytes(32)).toString('base64url'));
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
    expect(challenge).not.toMatch(/[+/=]/);
    expect(generateState(countingBytes)).toBe('000102030405060708090a0b0c0d0e0f');

    const url = new URL(buildAuthorizeUrl({ state: 'abc123', challenge }));
    expect(url.origin + url.pathname).toBe(CHATGPT_AUTHORIZE_URL);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code', client_id: CHATGPT_CLIENT_ID, redirect_uri: CHATGPT_REDIRECT_URI, scope: CHATGPT_SCOPE, state: 'abc123',
      code_challenge: challenge, code_challenge_method: 'S256', id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true',
    });

    expect(Object.fromEntries(new URLSearchParams(exchangeBody({ code: 'the code', verifier: 'v_1-2' })))).toEqual({
      grant_type: 'authorization_code', client_id: CHATGPT_CLIENT_ID, code: 'the code', code_verifier: 'v_1-2', redirect_uri: CHATGPT_REDIRECT_URI,
    });
    expect(Object.fromEntries(new URLSearchParams(refreshBody({ refreshToken: 'rt-xyz' })))).toEqual({
      grant_type: 'refresh_token', client_id: CHATGPT_CLIENT_ID, refresh_token: 'rt-xyz',
    });
    // An unusable lifetime means "already expired", never "valid forever".
    expect(tokenExpiresAt(864000, NOW)).toBe(NOW + 864000_000);
    expect(tokenExpiresAt('3600', NOW)).toBe(NOW + 3600_000);
    expect(tokenExpiresAt(undefined, NOW)).toBe(NOW);
    expect(tokenExpiresAt(-5, NOW)).toBe(NOW);
  });

  it('reads the account id, plan and email from the tokens, and survives junk', () => {
    const access = jwt({ [AUTH]: { chatgpt_account_id: 'acct-0000', chatgpt_plan_type: 'free' }, 'https://api.openai.com/profile': { email: 'user@example.com' }, exp: 1791189231 });
    const id = jwt({ email: 'id@example.com', [AUTH]: { chatgpt_account_id: 'acct-0000', chatgpt_plan_type: 'free' } });
    expect(decodeJwtClaims(access)?.exp).toBe(1791189231);
    expect(decodeJwtClaims(`h.${Buffer.from('{"a":"+/"}').toString('base64')}.s`)).toEqual({ a: '+/' }); // padded standard base64 too
    for (const junk of ['not.a.jwt', 'two.parts', undefined, `h.${Buffer.from('[1]').toString('base64url')}.s`]) expect(decodeJwtClaims(junk)).toBeNull();

    expect(accountFromTokens({ accessToken: access, idToken: id })).toEqual({ accountId: 'acct-0000', plan: 'free', email: 'user@example.com' });
    // The id token is only needed when the access token carries no email.
    const noProfile = jwt({ [AUTH]: { chatgpt_account_id: 'acct-0000', chatgpt_plan_type: 'plus' } });
    expect(accountFromTokens({ accessToken: noProfile, idToken: id })).toEqual({ accountId: 'acct-0000', plan: 'plus', email: 'id@example.com' });
    expect(accountFromTokens({ accessToken: noProfile })).toEqual({ accountId: 'acct-0000', plan: 'plus', email: '' });
    expect(accountFromTokens({ accessToken: jwt({ sub: 'x' }), idToken: jwt({ email: 'e@x' }) })).toBeNull(); // no account id: nothing to address
  });
});

describe('reading usage and the model list from ChatGPT\'s replies', () => {
  it('turns usage bodies and headers into windows, files them by length, and labels them', () => {
    const free = parseUsageBody(fixture('usage.free.json'), NOW)!;
    expect(free).toMatchObject({ plan: 'free', limitReached: false });
    expect(free.windows).toEqual([{ minutes: 43200, usedPercent: 0, resetsAt: iso(1791189231 * 1000) }]);
    expect(parseUsageBody({ hello: 1 }, NOW)).toBeNull();
    expect(parseUsageBody('nope', NOW)).toBeNull();

    const plus = parseUsageBody({
      plan_type: 'plus',
      rate_limit: { limit_reached: true,
        primary_window: { used_percent: 87.5, limit_window_seconds: 18000, reset_after_seconds: 1200 },
        secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1757505600 } },
    }, NOW)!;
    expect(plus).toMatchObject({ plan: 'plus', limitReached: true });
    expect(plus.windows).toEqual([
      { minutes: 300, usedPercent: 87.5, resetsAt: iso(NOW + 1200_000) },
      { minutes: 10080, usedPercent: 40, resetsAt: iso(1757505600 * 1000) },
    ]);

    const { headers } = fixture('responses-headers.free.json') as { headers: Record<string, string> };
    const fromFixture = parseUsageHeaders((n) => headers[n.toLowerCase()] ?? null, NOW)!;
    expect(fromFixture.plan).toBe('free');
    expect(fromFixture.windows).toEqual([{ minutes: 43200, usedPercent: 0, resetsAt: iso(1791189238 * 1000) }]);
    expect(parseUsageHeaders(() => null, NOW)).toBeNull(); // no window headers: not a usage reply
    const h: Record<string, string> = {
      'x-codex-plan-type': 'plus',
      'x-codex-primary-used-percent': '12', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': '', 'x-codex-primary-reset-after-seconds': '600',
      'x-codex-secondary-used-percent': '3.5', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': '1757505600', 'x-codex-secondary-reset-after-seconds': '0',
    };
    expect(parseUsageHeaders((n) => h[n] ?? null, NOW)).toEqual({ plan: 'plus', windows: [
      { minutes: 300, usedPercent: 12, resetsAt: iso(NOW + 600_000) },
      { minutes: 10080, usedPercent: 3.5, resetsAt: iso(1757505600 * 1000) },
    ] });

    expect(toChatGptUsage({ windows: [
      { minutes: 300, usedPercent: 10, resetsAt: 'A' }, { minutes: 10080, usedPercent: 20, resetsAt: 'B' }, { minutes: 43200, usedPercent: 0, resetsAt: 'C' },
    ] })).toEqual({ five_hour: { utilization: 10, resets_at: 'A' }, seven_day: { utilization: 20, resets_at: 'B' }, other: [{ minutes: 43200, utilization: 0, resets_at: 'C' }] });
    expect(Object.keys(toChatGptUsage(free))).toEqual(['other']); // the free plan gets only `other`
    expect(toChatGptUsage({ windows: [] })).toEqual({});

    expect([epochToMs(1791189231), epochToMs('1791189231'), epochToMs(1791189231000)]).toEqual([1791189231000, 1791189231000, 1791189231000]);
    for (const bad of ['', 0, null]) expect(epochToMs(bad)).toBeNull();
    expect([300, 10080, 43200, 1440, 2880, 60, 90].map(windowLabel)).toEqual(['5-hour', 'weekly', '30-day', '1-day', '2-day', '1-hour', '2-hour']);
  });

  it('lists only visible models by priority, keeps default and maximum context apart, and survives junk', () => {
    const rows = parseModelsManifest(fixture('models.json'));
    expect(rows.map((r) => r.id)).toEqual(['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini']);
    for (const r of rows) expect(r).toMatchObject({ providerId: 'chatgpt', supportsTools: true, supportsReasoning: true, supportsVision: true, contextLength: 272000 });
    expect(rows.some((r) => 'pricing' in r)).toBe(false);
    expect(rows.find((r) => r.id === 'gpt-5.6-terra')).toMatchObject({ maxContextLength: 872000 });
    expect(rows.find((r) => r.id === 'gpt-5.5')).toMatchObject({ maxContextLength: 272000 });
    for (const maximum of [undefined, null, 0, -1, NaN, Infinity, true, '872000', 1.5]) {
      const [row] = parseModelsManifest({ models: [{ slug: 'model', visibility: 'list', context_window: 272000, max_context_window: maximum }] });
      expect(row.contextLength).toBe(272000);
      expect(row.maxContextLength).toBeUndefined();
    }

    const odd = parseModelsManifest({ models: [
      { slug: 'zz-last', visibility: 'list', priority: 9 },
      { slug: 'b-first', visibility: 'list', priority: 1, supported_reasoning_levels: [], input_modalities: ['text'] },
      { slug: 'hidden', visibility: 'hide', priority: 0 }, { visibility: 'list', priority: 0 }, 'garbage',
    ] });
    expect(odd.map((r) => r.id)).toEqual(['b-first', 'zz-last']);
    expect(odd[0]).toEqual({ id: 'b-first', providerId: 'chatgpt', label: 'B First', supportsTools: true, supportsReasoning: false, supportsVision: false });
    expect(odd[1].supportsVision).toBeUndefined(); // the row did not say
    expect(parseModelsManifest(null)).toEqual([]);
    expect(parseModelsManifest({ models: 'x' })).toEqual([]);
  });
});

// A limit on one model and extra credits, shown only when the body carries them.
describe('usage extras', () => {
  const rate_limit = { primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_after_seconds: 60 } };
  it('keeps extra credits and each model\u2019s fuller window', () => {
    const parsed = parseUsageBody({
      rate_limit,
      credits: { has_credits: true, unlimited: false, balance: '1250.5' },
      additional_rate_limits: [{ limit_name: 'GPT-X', rate_limit: {
        primary_window: { used_percent: 5, limit_window_seconds: 18000, reset_after_seconds: 60 },
        secondary_window: { used_percent: 41, limit_window_seconds: 604800, reset_after_seconds: 120 },
      } }],
    }, NOW)!;
    expect(parsed.extras).toEqual({
      credits: { balance: 1250.5, unlimited: false },
      modelLimits: [{ model: 'GPT-X', utilization: 41, resets_at: iso(NOW + 120 * 1000) }],
    });
  });
  it('shows nothing for a plan with neither, or a shape it does not know', () => {
    expect(parseUsageBody(fixture('usage.free.json'), NOW)!.extras).toEqual({});
    expect(parseUsageBody({ rate_limit, credits: { has_credits: true }, additional_rate_limits: [{ limit_name: 'x' }, 7] }, NOW)!.extras).toEqual({});
  });
});

describe('hitting a plan limit', () => {
  const tue = new Date(2026, 8, 8, 18, 43).toISOString(); // local time, so the clock reads the same in any timezone
  const limitBody = (resets_at?: number) => ({ error: { code: 'usage_limit_reached', message: 'You have hit your usage limit.', plan_type: 'plus', ...(resets_at !== undefined ? { resets_at } : {}) } });
  const win = (minutes: number, usedPercent: number, resetsAt: string) => ({ minutes, usedPercent, resetsAt });
  const classify = (o: Record<string, unknown>) => classifyErrorBody({ status: 429, now: NOW, ...o } as Parameters<typeof classifyErrorBody>[0]);

  it('words the limit with the hand-rolled clock (never the computer\'s locale), the full day name, and the matching upgrade page', () => {
    const spy = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockReturnValue('18:43');
    try {
      expect(chatGptLimitMessage('5-hour', tue)).toContain('6:43pm'); // not "18:43" on a 24-hour machine
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
    expect(CHATGPT_UPGRADE_URL).toBe('https://chatgpt.com/explore/pro');
    expect(chatGptLimitMessage('weekly', tue)).toContain(formatDayLong(new Date(tue))); // same form as the 7-day chip
    expect(chatGptLimitMessage('30-day', new Date(2026, 9, 3, 18, 43).toISOString())).toContain('Oct 3');
    const garbage = chatGptLimitMessage('weekly', '');
    expect(garbage).not.toMatch(/Tuesday|Monday|Wednesday|Thursday|Friday|Saturday|Sunday|undefined|NaN|Invalid/);
    expect(garbage).toContain('later');
    for (const label of ['5-hour', 'weekly', '30-day']) expect(isChatGptLimitMessage(chatGptLimitMessage(label, tue))).toBe(true);
  });

  it('names the window that ran out: from the reset time, then the usage snapshot, then the retry-after header, then "later"', () => {
    // Reset in epoch ms or seconds (or a JSON string body) under 5h away: the 5-hour window.
    const near = NOW + 2 * HOUR;
    expect(classify({ body: limitBody(near) })).toEqual({ kind: 'limit', windowLabel: '5-hour', resetsAt: iso(near), message: chatGptLimitMessage('5-hour', iso(near)) });
    const sec = Math.floor((NOW + 3 * HOUR) / 1000);
    expect(classify({ body: JSON.stringify(limitBody(sec)) })).toMatchObject({ kind: 'limit', resetsAt: iso(sec * 1000) });

    // A reset matching a snapshot window names THAT window: the free plan's 30-day one.
    const far = NOW + 20 * DAY;
    expect(classify({ body: limitBody(far), lastUsage: { plan: 'free', windows: [win(43200, 100, iso(far + 30_000))] } }))
      .toEqual({ kind: 'limit', windowLabel: '30-day', windowMinutes: 43200, resetsAt: iso(far), message: chatGptLimitMessage('30-day', iso(far)) });
    // More than 5h away with no snapshot: weekly.
    expect(classify({ body: limitBody(NOW + 3 * DAY) })).toMatchObject({ windowLabel: 'weekly', resetsAt: iso(NOW + 3 * DAY) });

    // No reset anywhere: the snapshot's MOST-USED window supplies label and reset (not its longest); a tie goes to the longer.
    const fiveFull = win(300, 100, iso(NOW + 2 * HOUR));
    const weekHalf = win(10080, 50, iso(NOW + 4 * DAY));
    expect(classify({ body: limitBody(), lastUsage: { plan: 'plus', windows: [fiveFull, weekHalf] } }))
      .toEqual({ kind: 'limit', windowLabel: '5-hour', windowMinutes: 300, resetsAt: fiveFull.resetsAt, message: chatGptLimitMessage('5-hour', fiveFull.resetsAt) });
    expect(classify({ body: limitBody(), lastUsage: { windows: [fiveFull, weekHalf].map((w) => ({ ...w, usedPercent: 100 })) } as ParsedUsage })).toMatchObject({ windowLabel: 'weekly', windowMinutes: 10080 });

    expect(classify({ body: limitBody(), headers: (n: string) => (n === 'retry-after' ? '1800' : null) })).toMatchObject({ windowLabel: '5-hour', resetsAt: iso(NOW + 1800_000) });
    expect(classify({ body: limitBody() })).toMatchObject({ kind: 'limit', windowLabel: 'weekly', resetsAt: '' });
  });

  it('tells a plan limit from a burst, and expired / blocked / other statuses apart', () => {
    expect(classify({ body: { error: { code: 'usage_not_included', message: 'x' } } }).kind).toBe('limit');
    expect(classify({ body: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } })).toEqual({ kind: 'other' });
    expect(classify({ body: 'Too Many Requests' })).toEqual({ kind: 'other' });
    expect(classify({ status: 401, body: { error: { message: 'Unauthorized' } } })).toEqual({ kind: 'expired' });

    const blocked = (body: unknown) => classify({ status: 403, body });
    // OpenAI's own text shows verbatim (trimmed; JSON wins over junk fields). A block hides every ChatGPT model until a new
    // sign-in, so it needs a reason from OpenAI: an empty body, a proxy's HTML page or a very long body fails only that reply.
    expect(blocked({ error: { message: 'Your workspace admin has disabled Codex.' } })).toEqual({ kind: 'blocked', reason: 'Your workspace admin has disabled Codex.' });
    expect(blocked({ detail: 'Plan does not include Codex.' })).toEqual({ kind: 'blocked', reason: 'Plan does not include Codex.' });
    expect(blocked(JSON.stringify({ detail: 'Plan does not include Codex.', extra: '<b>' }))).toEqual({ kind: 'blocked', reason: 'Plan does not include Codex.' });
    expect(blocked('  Forbidden by policy \n')).toEqual({ kind: 'blocked', reason: 'Forbidden by policy' });
    for (const body of ['', '<!DOCTYPE html><html><head><title>403 Forbidden</title></head><body>…</body></html>', 'x'.repeat(301)]) {
      expect(blocked(body)).toEqual({ kind: 'other' });
    }
    expect(classify({ status: 400, body: { detail: 'Stream must be set to true' } })).toEqual({ kind: 'other' });
    expect(classify({ status: 500, body: 'oops' })).toEqual({ kind: 'other' });
  });

  // Both retry layers key on statusCode/status/code: a 429 here would be retried three times and then suffixed
  // "(provider error 429)", breaking the card's wording. So the thrown errors own none of them.
  it.each([
    ['limit', limitError(chatGptLimitMessage('weekly', tue)), chatGptLimitMessage('weekly', tue)],
    ['expired', expiredError(), CHATGPT_SIGN_IN_EXPIRED_MESSAGE],
    ['blocked', blockedError('Your workspace admin has disabled Codex.'), 'Your workspace admin has disabled Codex.'],
  ])('the %s error carries no status fields and reaches the person unchanged', (_n, err, message) => {
    for (const key of ['statusCode', 'status', 'code']) expect(Object.prototype.hasOwnProperty.call(err, key)).toBe(false);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(message);
    expect(describeProviderError(err)).toBe(message);
  });
});
