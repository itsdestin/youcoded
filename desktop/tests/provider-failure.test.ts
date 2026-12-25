import { describe, it, expect, vi } from 'vitest';
import { createServer, type AddressInfo } from 'net';
import { generateText } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { classifyFailure, retryAfterSeconds, retryWaitMs, abortableDelay, longWaitLine, closedLocalAppLine, MAX_RETRY_AFTER_MS, TEMPORARY_RETRY_DELAYS_MS } from '../src/main/providers/provider-failure';

/** An AI SDK APICallError-shaped object, as the providers throw them. */
const api = (statusCode: number | undefined, body?: unknown, extra: Record<string, unknown> = {}) =>
  ({ statusCode, responseBody: body === undefined ? undefined : JSON.stringify(body), ...extra });
const anthropic = (status: number, type: string, message: string, more: Record<string, unknown> = {}) =>
  api(status, { type: 'error', error: { type, message, ...more } });

describe('classifyFailure sorts provider errors by their documented shape', () => {
  it("Gemini's 400 API_KEY_INVALID is a rejected key, not an unknown failure", () => {
    const err = api(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } });
    expect(classifyFailure(err)).toMatchObject({ kind: 'account', code: 'key-rejected' });
  });

  it.each([
    ['Anthropic overloaded (529)', anthropic(529, 'overloaded_error', 'Overloaded'), 'temporary', 'overloaded'],
    ['Anthropic rate limit (429 with retry-after)', { ...anthropic(429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit'), responseHeaders: { 'retry-after': '12' } }, 'temporary', 'rate-limited'],
    ['Anthropic server error (500)', anthropic(500, 'api_error', 'Internal server error'), 'temporary', 'server-error'],
    ['OpenAI 503', api(503, { error: { message: 'The server is overloaded', type: 'server_error' } }), 'temporary', 'server-error'],
    ['Gemini 429 RESOURCE_EXHAUSTED', api(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }), 'temporary', 'rate-limited'],
    ['OpenRouter 408 upstream timeout', api(408, { error: { code: 408, message: 'Timed out' } }), 'temporary', 'provider-timeout'],
    ['OpenRouter mid-stream upstream failure (200 with error chunk)', { message: 'Provider returned error', code: 502, error: { code: 502 }, data: { error: { code: 502, message: 'Upstream error' } } }, 'temporary', 'upstream-error'],
    ['the AI SDK network wrapper', { message: 'Cannot connect to API: getaddrinfo EAI_AGAIN chatgpt.com' }, 'temporary', 'network'],
    ['a raw socket reset several causes deep', { message: 'fetch failed', cause: { message: 'other side closed', cause: { code: 'UND_ERR_SOCKET' } } }, 'temporary', 'network'],
    ['a garbled 2xx the SDK could not parse', { message: 'Failed to process successful response', statusCode: 200 }, 'temporary', 'garbled-response'],
  ])('%s → temporary', (_name, err, kind, code) => {
    expect(classifyFailure(err)).toMatchObject({ kind, code });
  });

  it.each([
    ['Anthropic spend cap (429, no retry-after, enforced_spend_limit_reached)', anthropic(429, 'rate_limit_error', 'You have reached your monthly spend cap', { details: { error_code: 'enforced_spend_limit_reached' } }), 'spend-limit'],
    ['Anthropic user-set spend limit (400)', anthropic(400, 'invalid_request_error', 'You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.'), 'spend-limit'],
    ['OpenAI insufficient_quota (429)', api(429, { error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } }), 'quota-exhausted'],
    ['OpenRouter out of credits (402)', api(402, { error: { code: 402, message: 'This request requires more credits' } }), 'out-of-credits'],
    ['Anthropic bad key (401)', anthropic(401, 'authentication_error', 'invalid x-api-key'), 'key-rejected'],
    ['OpenAI bad key', api(401, { error: { code: 'invalid_api_key', message: 'Incorrect API key provided' } }), 'key-rejected'],
    ['Anthropic key with no credit (400)', anthropic(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'), 'out-of-credits'],
    ['Anthropic permission (403)', anthropic(403, 'permission_error', 'Your API key does not have permission'), 'no-access'],
    ['model not found (404)', anthropic(404, 'not_found_error', 'model: claude-x'), 'model-unavailable'],
  ])('%s → account (never retried)', (_name, err, code) => {
    expect(classifyFailure(err)).toMatchObject({ kind: 'account', code });
  });

  it('keeps a code an earlier layer already decided (OpenRouter key check, ChatGPT sign-in)', () => {
    expect(classifyFailure({ message: 'Your OpenRouter key was rejected', errorCode: 'openrouter-key-rejected' })).toEqual({ kind: 'account', code: 'openrouter-key-rejected' });
    // …including through the step-retry wrapper.
    expect(classifyFailure({ lastError: { errorCode: 'chatgpt-signin-expired' } })).toEqual({ kind: 'account', code: 'chatgpt-signin-expired' });
  });

  it.each([
    ['Anthropic prompt is too long', anthropic(400, 'invalid_request_error', 'prompt is too long: 210000 tokens > 200000 maximum'), 'context-too-long'],
    ['OpenAI context_length_exceeded', api(400, { error: { code: 'context_length_exceeded', message: 'This model\'s maximum context length is 128000 tokens' } }), 'context-too-long'],
    ['OpenRouter context_length_exceeded', api(400, { error: { message: 'too long', metadata: { error_type: 'context_length_exceeded' } } }), 'context-too-long'],
    ['llama.cpp exceed_context_size_error', api(400, { error: { type: 'exceed_context_size_error', message: 'the request exceeds the available context size' } }), 'context-too-long'],
    ['Anthropic request_too_large (413)', anthropic(413, 'request_too_large', 'Request exceeds the maximum allowed number of bytes'), 'request-too-large'],
  ])('%s → too-long', (_name, err, code) => {
    expect(classifyFailure(err)).toMatchObject({ kind: 'too-long', code });
  });

  it('OpenRouter moderation (403 with reasons) is blocked, not an account problem', () => {
    expect(classifyFailure(api(403, { error: { code: 403, message: 'flagged', metadata: { reasons: ['violence'], flagged_input: '…' } } }))).toMatchObject({ kind: 'blocked', code: 'moderation' });
  });

  it('anything unrecognised is unknown — a plain 400, prose that merely mentions a word, junk', () => {
    expect(classifyFailure(anthropic(400, 'invalid_request_error', 'messages: text content blocks must be non-empty'))).toEqual({ kind: 'unknown', code: 'unknown' });
    expect(classifyFailure(new Error('the network team is overloaded with tickets'))).toEqual({ kind: 'unknown', code: 'unknown' });
    expect(classifyFailure(null)).toEqual({ kind: 'unknown', code: 'unknown' });
    expect(classifyFailure('rate limited')).toEqual({ kind: 'unknown', code: 'unknown' });
  });
});

describe("Google's 429 says which quota ran out and how long to wait only in error.details", () => {
  const google429 = (violation: Record<string, unknown>, retryDelay = '34s') => {
    const error = { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota.', details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [violation] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
    ] };
    // The SDK's parsed `data` keeps none of the details.
    return api(429, { error }, { data: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: error.message } } });
  };

  it.each([
    ['a daily quota', { quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }],
    ['a model the free tier allows none of', { quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '0' }],
  ])('%s is used up, not sending too fast', (_name, violation) => {
    expect(classifyFailure(google429(violation))).toEqual({ kind: 'account', code: 'quota-exhausted' });
  });

  it('a per-minute limit waits as long as Google asks', () => {
    expect(classifyFailure(google429({ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel', quotaValue: '10' }))).toEqual({ kind: 'temporary', code: 'rate-limited', retryAfterSec: 34 });
  });
});

describe('retry-after and the wait before each retry', () => {
  it('reads delta-seconds and HTTP-date forms, case-insensitively; ignores junk and absurd values', () => {
    expect(retryAfterSeconds({ responseHeaders: { 'Retry-After': '7' } })).toBe(7);
    expect(retryAfterSeconds({ responseHeaders: { 'retry-after': new Date(1_000_000 + 30_000).toUTCString() } }, 1_000_000)).toBe(30);
    expect(retryAfterSeconds({ responseHeaders: { 'retry-after': 'soon' } })).toBeUndefined();
    expect(retryAfterSeconds({ responseHeaders: { 'retry-after': '999999' } })).toBeUndefined();
    expect(retryAfterSeconds({})).toBeUndefined();
  });

  it('retries only temporary failures, honours a retry-after of up to a minute, and stops when the delays run out', () => {
    const delays = [100, 200];
    const overloaded = anthropic(529, 'overloaded_error', 'Overloaded');
    expect(retryWaitMs(overloaded, 0, delays)).toBe(100);
    expect(retryWaitMs(overloaded, 1, delays)).toBe(200);
    expect(retryWaitMs(overloaded, 2, delays)).toBeNull();
    expect(retryWaitMs({ ...overloaded, responseHeaders: { 'retry-after': '5' } }, 0, delays)).toBe(5_000);
    expect(retryWaitMs({ ...overloaded, responseHeaders: { 'retry-after': String(MAX_RETRY_AFTER_MS / 1000) } }, 0, delays)).toBe(MAX_RETRY_AFTER_MS);
    // Asked to wait an hour, six one-minute retries only delayed the card and then said "about a minute".
    const hour = { ...overloaded, responseHeaders: { 'retry-after': '3600' } };
    expect(classifyFailure(hour)).toEqual({ kind: 'temporary', code: 'long-wait', retryAfterSec: 3600 });
    expect(retryWaitMs(hour, 0, delays)).toBeNull();
    const noon = new Date(2026, 0, 5, 12, 0).getTime();
    expect(longWaitLine(3600, noon)).toMatch(/^The provider asked to wait\. Try again after 1:00\sPM\.$/);
    expect(longWaitLine(20 * 3600, noon)).toMatch(/after Jan 6\D+8:00\sAM\.$/);
    // A spend cap is never retried, even though it is a 429.
    expect(retryWaitMs(anthropic(429, 'rate_limit_error', 'cap', { details: { error_code: 'enforced_spend_limit_reached' } }), 0, delays)).toBeNull();
    expect(retryWaitMs(anthropic(401, 'authentication_error', 'bad key'), 0, delays)).toBeNull();
  });

  it('a reply that never sent its finish signal is temporary, but re-run only twice: some servers never send one', () => {
    const cut = new Error('Response stream ended without a finish reason.');
    expect(classifyFailure(cut)).toEqual({ kind: 'temporary', code: 'unfinished' });
    expect(retryWaitMs(cut, 1, TEMPORARY_RETRY_DELAYS_MS)).toBe(2_000);
    expect(retryWaitMs(cut, 2, TEMPORARY_RETRY_DELAYS_MS)).toBeNull();
  });

  // "Check your internet connection" is wrong when the server that is down is on this computer or the LAN.
  it('a model server here that is not answering has its own code, never the internet one', () => {
    const refused = { message: 'Cannot connect to API: connect ECONNREFUSED 127.0.0.1:11434', url: 'http://127.0.0.1:11434/v1/chat/completions' };
    expect(classifyFailure(refused)).toEqual({ kind: 'temporary', code: 'local-unreachable' });
    // A stream dropped mid-reply carries no url: the chat's provider type still says it is local.
    expect(classifyFailure({ message: 'terminated', cause: { code: 'UND_ERR_SOCKET' } }, 'local-engine')).toEqual({ kind: 'temporary', code: 'local-unreachable' });
    expect(retryWaitMs(refused, 0, TEMPORARY_RETRY_DELAYS_MS)).toBe(1_000);
  });

  it('a refused connection to a local model app is named and given up on in seconds', () => {
    // Node's happy-eyeballs shape for localhost: the SDK's own reason is empty, the code is two causes down.
    const refused = { message: 'Cannot connect to API: ', url: 'http://localhost:1234/v1/chat/completions', cause: { message: 'fetch failed', cause: { code: 'ECONNREFUSED' } } };
    expect(closedLocalAppLine(refused, 'openai-compatible')).toBe("LM Studio isn't running, or its server is off. Open it, then Try again.");
    expect(closedLocalAppLine({ ...refused, url: 'http://127.0.0.1:11434/v1' }, 'openai-compatible')).toBe("Ollama isn't running. Open it, then Try again.");
    // Another computer's port says nothing about which app it is.
    expect(closedLocalAppLine({ ...refused, url: 'http://192.168.1.5:1234/v1' }, 'openai-compatible')).toBe("The model server isn't running. Start it, then Try again.");
    const waits = [0, 1, 2].map((n) => retryWaitMs(refused, n, TEMPORARY_RETRY_DELAYS_MS, 'openai-compatible'));
    expect(waits).toEqual([1_000, 2_000, null]);
    // The built-in engine refuses briefly while it restarts, and keeps the full ladder; so does a cloud provider.
    expect(closedLocalAppLine(refused, 'local-engine')).toBeNull();
    expect(retryWaitMs(refused, 4, TEMPORARY_RETRY_DELAYS_MS, 'local-engine')).toBe(15_000);
    expect(closedLocalAppLine({ ...refused, url: 'https://api.openai.com/v1' }, 'openai-compatible')).toBeNull();
  });

  it('a local engine that crashed or cannot start has its own code and is not retried', () => {
    for (const [engineFailure, code] of [['crashed', 'engine-stopped'], ['start', 'engine-start']]) {
      const error = Object.assign(new Error('x'), { engineFailure });
      expect(classifyFailure(error)).toEqual({ kind: 'unknown', code });
      expect(retryWaitMs(error, 0, TEMPORARY_RETRY_DELAYS_MS)).toBeNull();
    }
  });

  it('abortableDelay ends at once when Stop is pressed, without the timer ever firing', async () => {
    vi.useFakeTimers();
    try {
      const stop = new AbortController();
      let done = false;
      const waiting = abortableDelay(10_000, stop.signal).then(() => { done = true; });
      await Promise.resolve();
      expect(done).toBe(false);          // still waiting: no time has passed
      stop.abort();
      await waiting;                     // resolves with the fake clock never advanced
      expect(done).toBe(true);
      expect(vi.getTimerCount()).toBe(0);   // and it cleared its own timer
    } finally { vi.useRealTimers(); }
  });
});

describe('logTurnFailure leaves a content-free trace of a turn that ended in a provider error', () => {
  it('logs the kind, code and status — never the provider message', async () => {
    const logger = await import('../src/main/logger');
    const spy = vi.spyOn(logger, 'log').mockImplementation(() => {});
    try {
      const { logTurnFailure } = await import('../src/main/providers/provider-failure');
      const r = logTurnFailure('s-1', anthropic(529, 'overloaded_error', 'secret conversation text'));
      expect(r).toMatchObject({ kind: 'temporary', code: 'overloaded' });
      expect(spy).toHaveBeenCalledWith('WARN', 'HarnessSession', 'turn ended with a provider error', { sessionId: 's-1', kind: 'temporary', code: 'overloaded', status: 529 });
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret conversation text');
    } finally { spy.mockRestore(); }
  });

  it('a too-long refusal also logs its token counts, and still none of its words', async () => {
    const logger = await import('../src/main/logger');
    const spy = vi.spyOn(logger, 'log').mockImplementation(() => {});
    try {
      const { logTurnFailure } = await import('../src/main/providers/provider-failure');
      const { ContextCannotFitError } = await import('../src/main/providers/context-overflow');
      const err = Object.assign(new ContextCannotFitError(), {
        message: 'secret words: request (34100 tokens) exceeds the available context size (32768 tokens)',
      });
      logTurnFailure('s-2', err);
      const fields = spy.mock.calls[0][3] as any;
      expect(fields.kind).toBe('too-long');
      expect(fields.tokenCounts).toEqual([34100, 32768]);
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret words');
    } finally { spy.mockRestore(); }
  });
});


// A local model that cannot LOAD must never ride the retry ladder.
describe('a failed local-model load (engine verdict in the error body)', () => {
  const loadError = (kind: string, code: string) => Object.assign(new Error('x'), {
    statusCode: 500,
    responseBody: JSON.stringify({ error: { code: 500, message: 'engine words', type: 'model_load_failed', metadata: { loadFailure: { kind, code } } } }),
  });
  it('a permanent one is its own kind and is never retried', () => {
    const e = loadError('permanent', 'newer-engine');
    expect(classifyFailure(e)).toEqual({ kind: 'model-load', code: 'newer-engine' });
    expect(retryWaitMs(e, 0, TEMPORARY_RETRY_DELAYS_MS)).toBeNull();
  });
  it('out of memory and unknown are not retried blindly either', () => {
    expect(retryWaitMs(loadError('memory', 'out-of-memory'), 0, TEMPORARY_RETRY_DELAYS_MS)).toBeNull();
    expect(retryWaitMs(loadError('unknown', 'unknown-load-failure'), 0, TEMPORARY_RETRY_DELAYS_MS)).toBeNull();
  });
  it('a passing condition is retried, but only twice - not the minute-long ladder', () => {
    const e = loadError('temporary', 'engine-busy');
    expect(retryWaitMs(e, 0, TEMPORARY_RETRY_DELAYS_MS)).toBe(1000);
    expect(retryWaitMs(e, 1, TEMPORARY_RETRY_DELAYS_MS)).toBe(2000);
    expect(retryWaitMs(e, 2, TEMPORARY_RETRY_DELAYS_MS)).toBeNull();
  });
  it('an ordinary 500 from any other provider is still retried as before', () => {
    expect(retryWaitMs(Object.assign(new Error('x'), { statusCode: 500 }), 0, TEMPORARY_RETRY_DELAYS_MS)).toBe(1000);
  });
});

// The AI SDK strips `data` to its own schema, so the load verdict must come from the raw body.
describe('classifyFailure reads the load verdict from the raw body', () => {
  it('keeps the code when the SDK stripped metadata from data', () => {
    const err: any = {
      statusCode: 500,
      data: { error: { message: 'x', type: 'model_load_failed', code: 500 } },
      responseBody: JSON.stringify({ error: { code: 500, message: 'x', type: 'model_load_failed', metadata: { loadFailure: { kind: 'permanent', code: 'newer-engine' } } } }),
    };
    expect(classifyFailure(err)).toEqual({ kind: 'model-load', code: 'newer-engine' });
  });
});

// openRouterTurnFetch turns this 402 into a 429 so it is retried; if the retries run out, the card must still
// name the credit, not sending speed.
describe('OpenRouter credit held by requests still running', () => {
  const held = api(429, { error: { code: 402, message: 'Too many requests in flight.', metadata: { limit_source: 'openrouter_in_flight_budget' } } });
  it('is retried under its own name', () => {
    expect(classifyFailure(held)).toMatchObject({ kind: 'temporary', code: 'credit-held' });
    expect(retryWaitMs(held, 0, TEMPORARY_RETRY_DELAYS_MS)).toBe(TEMPORARY_RETRY_DELAYS_MS[0]);
  });
});

describe('a model app that is really not listening', () => {
  it('names the service as the person added it when the address does not say which app', () => {
    const refused = { url: 'http://192.168.1.5:1234/v1', cause: { code: 'ECONNREFUSED' } };
    expect(closedLocalAppLine(refused, 'openai-compatible', 'Test Cloud')).toBe("Couldn't reach Test Cloud. Check that it is running, then Try again.");
  });

  it('is recognised from the error the SDK and Node actually throw', async () => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((done) => server.close(() => done()));
    // "localhost" tries two addresses, which is the shape whose reason comes out empty.
    const model = createOpenAICompatible({ name: 'x', baseURL: `http://localhost:${port}/v1` })('m');
    const error = await generateText({ model, prompt: 'hi', maxRetries: 0 }).then(() => null, (e: unknown) => e);
    expect(closedLocalAppLine(error, 'openai-compatible')).toBe("The model server isn't running. Start it, then Try again.");
  });
});
