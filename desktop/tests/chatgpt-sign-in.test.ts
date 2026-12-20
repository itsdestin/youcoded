// ChatGptAuth end to end: a REAL http listener on an ephemeral port, a routed fake `fetch` for OpenAI, a manual clock for
// OUR timers, the real SecretsStore and a tmp userData dir. Each test follows one thing a person does with the sign-in.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as http from 'http';
import * as net from 'net';
import { safeStorage } from 'electron';
import { readStripped } from './helpers/guard-scope';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { mutateFileUnderLock } from '../src/main/artifacts/cas-write';
import {
  ChatGptAuth, CHATGPT_ACCOUNT_FILE, CHATGPT_PORT_IN_USE_MESSAGE, CHATGPT_KEYCHAIN_UNAVAILABLE_MESSAGE, CHATGPT_LOCK_HELD_MESSAGE,
  CALLBACK_PAGE_DONE, CALLBACK_PAGE_FAILED, CALLBACK_PAGE_TIMED_OUT, DEFAULT_SIGN_IN_TIMEOUT_MS, LINGER_MS, USAGE_POLL_MS, USAGE_DEBOUNCE_MS,
  type ChatGptAuthDeps, type ListenFn, type TimerFns, type TimerHandle,
} from '../src/main/providers/chatgpt-auth';
import {
  CHATGPT_TOKEN_URL, CHATGPT_USAGE_URL, CHATGPT_CODEX_BASE_URL, CHATGPT_SIGN_IN_EXPIRED_MESSAGE, CHATGPT_SIGN_IN_REQUIRED_MESSAGE, chatGptModelsUrl,
} from '../src/main/providers/chatgpt-oauth';
import { chatGptLimitMessage } from '../src/shared/chatgpt-types';
import { ChatGptRequestDiagnostics, withChatGptRequest, bindChatGptRequest } from '../src/main/providers/chatgpt-request-diagnostics';
import { chatGptMiddleware } from '../src/main/providers/chatgpt-model';
import { createExperimentRequestGuard, experimentGuardForProfile } from '../src/main/providers/luna-request-guard';
import { createOpenAI } from '@ai-sdk/openai';
import { wrapLanguageModel, streamText } from 'ai';

// The lock primitive is real except in the one test that makes it report "lock held" five times.
vi.mock('../src/main/artifacts/cas-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/artifacts/cas-write')>();
  return { ...actual, mutateFileUnderLock: vi.fn(actual.mutateFileUnderLock) };
});

const T0 = Date.parse('2026-09-05T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const APP_VERSION = '1.2.4';
const CODEX_URL = `${CHATGPT_CODEX_BASE_URL}/responses`;
// Lands in every fake token's signature, so "no token in the file / logs / an error" is one string search.
// Built from pieces so a secret scanner does not mistake it for a credential.
const MARK = 'SIGMARK' + 'ERxyz';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (payload: Record<string, unknown>, marker = MARK) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.${marker}`;
const accessJwt = (o: { plan?: string; marker?: string } = {}) => jwt({
  'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_plan_type: o.plan ?? 'plus' },
  'https://api.openai.com/profile': { email: 'd@example.com' },
}, o.marker);
const idJwt = () => jwt({ email: 'd@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } });

/** A manual clock: real I/O keeps flowing, only OUR timers are under test control. */
class FakeClock implements TimerFns {
  now = T0;
  private seq = 0;
  readonly entries = new Map<number, { at: number; fn: () => void; every?: number; unrefed: boolean }>();
  private add(fn: () => void, ms: number, every?: number): TimerHandle & { id: number } {
    const id = ++this.seq;
    this.entries.set(id, { at: this.now + ms, fn, every, unrefed: false });
    return { id, unref: () => { const e = this.entries.get(id); if (e) e.unrefed = true; } };
  }
  setTimeout(fn: () => void, ms: number) { return this.add(fn, ms); }
  setInterval(fn: () => void, ms: number) { return this.add(fn, ms, ms); }
  clearTimeout(t: TimerHandle) { this.entries.delete((t as { id: number }).id); }
  clearInterval(t: TimerHandle) { this.entries.delete((t as { id: number }).id); }
  timeouts() { return [...this.entries.values()].filter((e) => e.every === undefined); }
  intervals() { return [...this.entries.values()].filter((e) => e.every !== undefined); }
  allUnrefed() { return [...this.entries.values()].every((e) => e.unrefed); }
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      let next: number | null = null;
      for (const [id, e] of this.entries) if (e.at <= target && (next === null || e.at < this.entries.get(next)!.at)) next = id;
      if (next === null) break;
      const e = this.entries.get(next)!;
      this.now = Math.max(this.now, e.at);
      if (e.every !== undefined) e.at += e.every; else this.entries.delete(next);
      e.fn();
      await settle();
    }
    this.now = target;
  }
}

/** Let fire-and-forget promise chains (and their file writes) run out. */
async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Token endpoint as OpenAI answers it. Each grant gets a distinct marker so a test can tell which token a request carried. */
function tokenRoute(o: { plan?: string; exchangeStatus?: number; refreshStatus?: number; refreshGate?: Promise<unknown>; exchangeGate?: Promise<unknown> } = {}): [string, Route] {
  let n = 0;
  return [CHATGPT_TOKEN_URL, async (_u, init) => {
    const params = new URLSearchParams(String(init.body));
    n += 1;
    if (params.get('grant_type') === 'authorization_code') {
      if (o.exchangeGate) await o.exchangeGate;
      if (o.exchangeStatus) return json(o.exchangeStatus, { error: 'invalid_grant', error_description: 'code already used' });
      return json(200, { access_token: accessJwt({ plan: o.plan, marker: `${MARK}-x${n}` }), refresh_token: `rt-x${n}-${MARK}`, id_token: idJwt(), expires_in: 864000 });
    }
    if (o.refreshGate) await o.refreshGate;
    if (o.refreshStatus) return json(o.refreshStatus, { error: 'invalid_grant', error_description: 'refresh token revoked' });
    return json(200, { access_token: accessJwt({ plan: o.plan, marker: `${MARK}-r${n}` }), refresh_token: `rt-r${n}-${MARK}`, expires_in: 864000 });
  }];
}

const usageBody = (plan = 'plus', now = T0) => ({
  plan_type: plan,
  rate_limit: {
    limit_reached: false,
    primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: Math.round((now + HOUR) / 1000) },
    secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_after_seconds: 86400, reset_at: Math.round((now + DAY) / 1000) },
  },
});
const MODELS_BODY = {
  models: [
    { slug: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list', priority: 1, context_window: 272000, supported_reasoning_levels: [{ effort: 'low' }] },
    { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 },
  ],
};

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = (s.address() as net.AddressInfo).port; s.close(() => resolve(port)); });
});
const portOpen = (port: number) => new Promise<boolean>((resolve) => {
  const sock = net.connect(port, '127.0.0.1');
  sock.once('connect', () => { sock.destroy(); resolve(true); });
  sock.once('error', () => resolve(false));
});
/** The injected listener: a REAL http server bound to the test's own port instead of 1455. */
const listenOn = (port: number): ListenFn => (_p, host, handler) => new Promise((resolve, reject) => {
  const s = http.createServer((req, res) => handler(req, res));
  s.once('error', reject);
  s.listen(port, host, () => resolve(s));
});
async function hit(port: number, pathAndQuery: string, method = 'GET') {
  const r = await fetch(`http://127.0.0.1:${port}${pathAndQuery}`, { method });
  return { status: r.status, text: await r.text() };
}

interface SeedOpts { expiresInMs?: number; plan?: string; usage?: Record<string, unknown>; models?: { rows: unknown[]; at: string }; blocked?: { reason: string; at: string }; withoutSecret?: boolean }
let h: ReturnType<typeof makeHarness>;
let liveAuths: ChatGptAuth[] = [];

function makeHarness(dir: string, port: number) {
  const clock = new FakeClock();
  const routes: Array<[string | RegExp, Route]> = [tokenRoute(), [CHATGPT_USAGE_URL, () => json(200, usageBody('plus', clock.now))], [chatGptModelsUrl(APP_VERSION), () => json(200, MODELS_BODY)]];
  const calls: Array<{ url: string; init: RequestInit }> = [];
  // Routes are consulted last-added-first so a test can override a default.
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    for (let i = routes.length - 1; i >= 0; i--) {
      const [m, route] = routes[i];
      if (typeof m === 'string' ? url === m || url.startsWith(m) : m.test(url)) return route(url, init ?? {});
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  const hh = {
    dir, port, clock, routes, calls,
    file: path.join(dir, CHATGPT_ACCOUNT_FILE),
    secrets: new SecretsStore(dir, getSecretStorage()),
    opened: [] as string[],
    logs: [] as Array<{ level: string; message: string; meta?: Record<string, unknown> }>,
    build(overrides: Partial<ChatGptAuthDeps> = {}) {
      const auth = new ChatGptAuth({
        userDataDir: dir, secrets: hh.secrets, appVersion: APP_VERSION,
        openExternal: async (url) => { hh.opened.push(url); },
        fetch: fakeFetch, listen: listenOn(port), isEncryptionAvailable: () => true,
        now: () => clock.now, timers: clock,
        randomBytes: (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + hh.opened.length) & 0xff),
        log: (level, message, meta) => { hh.logs.push({ level, message, meta }); },
        ...overrides,
      });
      liveAuths.push(auth);
      return auth;
    },
    async seed(o: SeedOpts = {}) {
      const blob = { access_token: accessJwt({ plan: o.plan, marker: `${MARK}-seed` }), refresh_token: `rt-seed-${MARK}`, id_token: idJwt(), expires_at: clock.now + (o.expiresInMs ?? 10 * DAY) };
      const ref = o.withoutSecret ? 'ref-from-another-machine' : await hh.secrets.set(JSON.stringify(blob));
      fs.writeFileSync(hh.file, JSON.stringify({
        v: 1, secretRef: ref, accountId: 'acct-1', email: 'd@example.com', plan: o.plan ?? 'plus',
        ...(o.usage ? { usage: o.usage } : {}), ...(o.models ? { models: o.models } : {}), ...(o.blocked ? { blocked: o.blocked } : {}),
      }));
      return ref;
    },
    state: () => new URL(hh.opened[hh.opened.length - 1]).searchParams.get('state')!,
    callback: (code = 'code-1', extra = '') => hit(port, `/auth/callback?state=${hh.state()}&code=${code}${extra}`),
    secretsFile(): Record<string, string> { try { return JSON.parse(fs.readFileSync(path.join(dir, 'native-secrets.json'), 'utf8')); } catch { return {}; } },
    callsTo: (url: string, grant?: string) => calls.filter((c) => c.url === url && (!grant || String(c.init.body).includes(`grant_type=${grant}`))),
    logged: (re: RegExp) => hh.logs.some((l) => re.test(l.message)),
    /** Sign in and finish the round with the right state. */
    async signedIn(auth: ChatGptAuth, opts?: { timeoutMs?: number }) {
      await auth.signIn(opts);
      const r = await hh.callback();
      await settle();
      return r;
    },
    /** Make the model endpoint answer `status`/`body`. */
    codex(status = 200, body: unknown = { ok: true }, headers: Record<string, string> = {}) { routes.push([CODEX_URL, () => json(status, body, headers)]); },
    sent: (i: number) => calls.filter((c) => c.url === CODEX_URL)[i].init.headers as Headers,
  };
  return hh;
}

beforeEach(async () => { h = makeHarness(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-chatgpt-auth-')), await freePort()); });
afterEach(async () => {
  for (const a of liveAuths) await a.dispose();
  liveAuths = [];
  vi.restoreAllMocks();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const gated = <T = void>() => deferred<T>();
/** Pause the first secrets.set so a test can act while a credential write is mid-flight. */
function pauseNextSet() {
  const entered = deferred(), gate = deferred();
  const realSet = h.secrets.set.bind(h.secrets);
  vi.spyOn(h.secrets, 'set').mockImplementationOnce(async (...args) => { entered.resolve(); await gate.promise; return realSet(...args); });
  return { entered: entered.promise, release: gate.resolve };
}

describe('signing in', () => {
  it('opens the browser, waits, and a good callback signs in — token never lands in the file, logs or the open port', async () => {
    const onSignedIn = vi.fn();
    const auth = h.build({ onSignedIn });
    expect(auth.status()).toEqual({ state: 'signed-out' });
    expect(await auth.signIn()).toBe(true);
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]).toContain('https://auth.openai.com/oauth/authorize?');
    expect(auth.status()).toEqual({ state: 'waiting' });
    expect(auth.isSignedIn()).toBe(false);
    expect(onSignedIn).not.toHaveBeenCalled();
    const wait = auth.waitForSignIn();

    // Anything but a GET of /auth/callback with OUR state changes nothing and never reaches OpenAI.
    expect((await hit(h.port, '/')).status).toBe(404);
    expect((await hit(h.port, `/auth/callback?state=${h.state()}&code=c`, 'POST')).status).toBe(404);
    expect((await hit(h.port, '/auth/callback?state=not-ours&code=stolen')).status).toBe(400);
    expect((await hit(h.port, '/auth/callback?code=stolen')).status).toBe(400);
    expect(auth.status()).toEqual({ state: 'waiting' });
    expect(h.callsTo(CHATGPT_TOKEN_URL)).toHaveLength(0);

    // A second signIn while waiting re-opens the SAME url, adds no timer and starts no new round.
    const timersBefore = h.clock.timeouts().map((t) => t.at);
    expect(await auth.signIn({ timeoutMs: 99_000 })).toBe(true);
    expect(h.opened[1]).toBe(h.opened[0]);
    expect(h.clock.timeouts().map((t) => t.at)).toEqual(timersBefore);
    expect(h.clock.intervals()).toHaveLength(0);

    const r = await h.callback();
    await settle();
    expect(r.status).toBe(200);
    expect(r.text).toContain(CALLBACK_PAGE_DONE);
    expect(await wait).toBe('signed-in');
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    // With no round in flight, a later waitForSignIn answers the last outcome instead of hanging or throwing.
    expect(await auth.waitForSignIn()).toBe('signed-in');

    const ex = h.callsTo(CHATGPT_TOKEN_URL, 'authorization_code');
    expect(ex).toHaveLength(1);
    const body = new URLSearchParams(String(ex[0].init.body));
    expect(body.get('code')).toBe('code-1');
    expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(auth.status()).toMatchObject({ state: 'signed-in', email: 'd@example.com' });
    expect(auth.signedInAccount()).toEqual({ accountId: 'acct-1', email: 'd@example.com', plan: 'plus', authGeneration: 1, credentialEpoch: expect.stringMatching(/^[0-9a-f]{32}$/) });

    const fileText = fs.readFileSync(h.file, 'utf8');
    expect(fileText).not.toContain(MARK);
    expect(fileText).toContain('"secretRef"');
    expect(fs.readFileSync(path.join(h.dir, 'native-secrets.json'), 'utf8')).not.toContain(MARK);
    expect(JSON.stringify(h.logs)).not.toContain(MARK);
    expect(await portOpen(h.port)).toBe(false);
  });

  it('after sign-in the usage poll starts (unref\'d), usage and models fill in, and the poll decides the plan', async () => {
    h.routes.push([CHATGPT_USAGE_URL, () => json(200, usageBody('pro', h.clock.now))]);
    const auth = h.build();
    await h.signedIn(auth);
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_USAGE_URL).length).toBeGreaterThanOrEqual(1));
    await vi.waitFor(() => expect(h.callsTo(chatGptModelsUrl(APP_VERSION))).toHaveLength(1));
    expect(h.clock.intervals().map((i) => i.every)).toEqual([USAGE_POLL_MS]);
    expect(h.clock.allUnrefed()).toBe(true);
    // The token claimed 'plus', the poll said 'pro': the poll wins.
    await vi.waitFor(() => expect(auth.status()).toMatchObject({ state: 'signed-in', plan: 'pro' }));
    expect(auth.usageForStatus()).toMatchObject({ five_hour: { utilization: 12 }, seven_day: { utilization: 30 } });
    const u = h.callsTo(CHATGPT_USAGE_URL)[0].init.headers as Record<string, string>;
    expect(u.authorization).toMatch(/^Bearer /);
    expect(u['chatgpt-account-id']).toBe('acct-1');
    // The models reply lands on its own tick, so wait on the stored result, not on the request count.
    await vi.waitFor(async () => expect(await auth.models()).toEqual([expect.objectContaining({ id: 'gpt-5.5', providerId: 'chatgpt', label: 'GPT-5.5' })]));
  });

  it('the credential epoch survives a restart, changes on every new sign-in and goes away with sign-out', async () => {
    const auth = h.build();
    await h.signedIn(auth);
    const epoch1 = auth.signedInAccount().credentialEpoch;
    expect(h.build().signedInAccount().credentialEpoch).toBe(epoch1);
    await h.signedIn(auth);
    const epoch2 = auth.signedInAccount().credentialEpoch;
    expect(epoch2).toMatch(/^[0-9a-f]{32}$/);
    expect(epoch2).not.toBe(epoch1);
    expect(await auth.signOut()).toBe(true);
    const fresh = h.build();
    expect(fresh.status()).toEqual({ state: 'signed-out' });
    expect(() => fresh.signedInAccount()).toThrow(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
  });

  it('a sign-in over an existing account replaces its secret and does not orphan the old one', async () => {
    const oldRef = await h.seed();
    const auth = h.build({ pollUsage: false });
    await h.signedIn(auth);
    expect(h.secrets.has(oldRef)).toBe(false);
    expect(Object.keys(h.secretsFile())).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).secretRef).not.toBe(oldRef);
  });
});

describe('a sign-in that does not work out', () => {
  it("OpenAI's error text reaches the log and waitForSignIn but never the page", async () => {
    const auth = h.build();
    await auth.signIn();
    const wait = auth.waitForSignIn();
    const injected = '<img src=x onerror=alert(1)>ATTACKER-TEXT';
    const r = await hit(h.port, `/auth/callback?state=${h.state()}&error=access_denied&error_description=${encodeURIComponent(injected)}`);
    expect(r.text).toContain(CALLBACK_PAGE_FAILED);
    expect(r.text).not.toContain('ATTACKER-TEXT');
    expect(await wait).toEqual({ error: injected });
    expect(h.logs.some((l) => JSON.stringify(l.meta).includes('ATTACKER-TEXT'))).toBe(true);
    await settle();
    expect(auth.status()).toEqual({ state: 'signed-out' });
    expect(h.callsTo(CHATGPT_TOKEN_URL)).toHaveLength(0);
    expect(await portOpen(h.port)).toBe(false);
  });

  it('a refused code exchange, or a keychain that fails after it, ends signed out with a fixed page and the real reason for the caller', async () => {
    h.routes.push(tokenRoute({ exchangeStatus: 400 }));
    let auth = h.build();
    await auth.signIn();
    let wait = auth.waitForSignIn();
    let r = await h.callback();
    expect(r.text).toContain(CALLBACK_PAGE_FAILED);
    expect(r.text).not.toContain('code already used');
    expect(await wait).toEqual({ error: expect.stringContaining('code already used') });
    expect(auth.status()).toEqual({ state: 'signed-out' });

    h.routes.push(tokenRoute());
    auth = h.build();
    vi.spyOn(h.secrets, 'set').mockRejectedValue(new Error('keychain vanished mid-flow'));
    await auth.signIn();
    wait = auth.waitForSignIn();
    r = await h.callback();
    // The store's own sentence is ours, so it may sit on the page and in the outcome.
    expect(r.text).toContain('keychain vanished mid-flow');
    expect(await wait).toEqual({ error: expect.stringContaining('keychain vanished mid-flow') });
    expect(auth.status()).toEqual({ state: 'signed-out' });
    expect(fs.existsSync(h.file)).toBe(false);
  });

  it('a port held by another program, or an unavailable keychain, throws before any browser opens', async () => {
    const squatter = http.createServer();
    await new Promise<void>((r) => squatter.listen(h.port, '127.0.0.1', () => r()));
    try {
      const auth = h.build();
      await expect(auth.signIn()).rejects.toThrow(CHATGPT_PORT_IN_USE_MESSAGE);
      expect(auth.status()).toEqual({ state: 'signed-out' });
    } finally {
      await new Promise<void>((r) => squatter.close(() => r()));
    }
    let bound = 0;
    const noWallet = h.build({ isEncryptionAvailable: () => false, listen: (...a) => { bound += 1; return listenOn(h.port)(...a); } });
    await expect(noWallet.signIn()).rejects.toThrow(CHATGPT_KEYCHAIN_UNAVAILABLE_MESSAGE);
    expect(bound).toBe(0);
    // The sentence IS the store's: with the keychain gone, SecretsStore.set throws the same text.
    vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(false);
    await expect(h.secrets.set('x')).rejects.toThrow(CHATGPT_KEYCHAIN_UNAVAILABLE_MESSAGE);
    expect(h.opened).toHaveLength(0);
  });

  it('a keychain that is only temporarily unavailable can be retried (store probe, and an async override)', async () => {
    const probe = vi.spyOn(h.secrets, 'assertAvailable').mockRejectedValueOnce(new Error('temporary storage failure')).mockResolvedValue(undefined);
    const viaStore = h.build({ isEncryptionAvailable: undefined });
    await expect(viaStore.signIn()).rejects.toThrow('temporary storage failure');
    expect(h.opened).toHaveLength(0);
    expect(await viaStore.signIn()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
    await viaStore.cancelSignIn();

    const available = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const viaOverride = h.build({ isEncryptionAvailable: available });
    await expect(viaOverride.signIn()).rejects.toThrow(CHATGPT_KEYCHAIN_UNAVAILABLE_MESSAGE);
    expect(await viaOverride.signIn()).toBe(true);
  });

  it.each(['signOut', 'cancelSignIn', 'dispose'] as const)('%s during a wallet wait prevents a late browser launch', async (action) => {
    const gate = gated<boolean>();
    const auth = h.build({ isEncryptionAvailable: () => gate.promise });
    const pending = auth.signIn();
    const stopped = auth[action]();
    gate.resolve(true);
    await stopped;
    expect(await pending).toBe(false);
    expect(h.opened).toHaveLength(0);
    expect(await portOpen(h.port)).toBe(false);
  });
});

describe('cancelling and timing out', () => {
  it('cancel and sign-out while waiting close the port, clear the timer and tell the waiter', async () => {
    for (const stop of ['cancelSignIn', 'signOut'] as const) {
      const auth = h.build();
      await auth.signIn();
      const wait = auth.waitForSignIn();
      expect(h.clock.timeouts()).toHaveLength(1);
      expect(await portOpen(h.port)).toBe(true);
      expect(await auth[stop]()).toBe(true);
      expect(await wait).toBe('cancelled');
      expect(auth.status()).toEqual({ state: 'signed-out' });
      expect(await portOpen(h.port)).toBe(false);
      expect(h.clock.timeouts()).toHaveLength(0);
      expect(fs.existsSync(h.file)).toBe(false);
    }
  });

  it('the round times out at exactly the chosen time, the port lingers one minute answering a fixed page, then a new sign-in works on the same port', async () => {
    const auth = h.build();
    await auth.signIn({ timeoutMs: 5_000 });
    const wait = auth.waitForSignIn();
    await h.clock.advance(4_999);
    expect(auth.status()).toEqual({ state: 'waiting' });
    await h.clock.advance(1);
    expect(await wait).toBe('timed-out');
    expect(auth.status()).toEqual({ state: 'signed-out' });

    // A late callback — even a valid one — gets the fixed page and changes nothing; so does any other path.
    const late = await h.callback('late');
    expect(late.text).toContain(CALLBACK_PAGE_TIMED_OUT);
    expect((await hit(h.port, '/anything')).text).toContain(CALLBACK_PAGE_TIMED_OUT);
    expect(h.callsTo(CHATGPT_TOKEN_URL)).toHaveLength(0);
    expect(fs.existsSync(h.file)).toBe(false);

    await h.clock.advance(LINGER_MS - 1);
    expect(await portOpen(h.port)).toBe(true);
    await h.clock.advance(1);
    await settle();
    expect(await portOpen(h.port)).toBe(false);

    // Same fixed port, only seconds after another timeout: the lingering server must be closed before binding.
    await auth.signIn({ timeoutMs: 1_000 });
    await h.clock.advance(1_000);
    await h.clock.advance(5_000);
    expect(await auth.signIn()).toBe(true);
    expect(h.clock.timeouts().map((t) => t.at)).toEqual([h.clock.now + DEFAULT_SIGN_IN_TIMEOUT_MS]);
    expect((await h.callback('code-2')).text).toContain(CALLBACK_PAGE_DONE);
    await settle();
    expect(auth.status()).toMatchObject({ state: 'signed-in' });
    // The old round's timer firing after success is a no-op.
    await h.clock.advance(60_000);
    expect(auth.status()).toMatchObject({ state: 'signed-in', email: 'd@example.com' });
  });

  it('while the code exchange is on the wire the screen still says waiting and the round timer does not end it', async () => {
    const gate = gated();
    h.routes.push(tokenRoute({ exchangeGate: gate.promise }));
    const auth = h.build();
    await auth.signIn();
    const pending = h.callback();
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_TOKEN_URL)).toHaveLength(1));
    await h.clock.advance(DEFAULT_SIGN_IN_TIMEOUT_MS);
    expect(auth.status()).toEqual({ state: 'waiting' });
    gate.resolve();
    expect((await pending).text).toContain(CALLBACK_PAGE_DONE);
    await settle();
    expect(auth.status()).toMatchObject({ state: 'signed-in' });
  });

  it('a cancel during the exchange, or exactly as the secret is saved, leaves no account file and no secret', async () => {
    const gate = gated();
    h.routes.push(tokenRoute({ exchangeGate: gate.promise }));
    let auth = h.build();
    const setSpy = vi.spyOn(h.secrets, 'set');
    await auth.signIn();
    const pending = h.callback().catch(() => ({ status: 0, text: '' }));
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_TOKEN_URL)).toHaveLength(1));
    await auth.cancelSignIn();
    gate.resolve();
    await pending;
    await vi.waitFor(() => expect(h.logged(/cancelled during the code exchange/)).toBe(true));
    expect(setSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(h.file)).toBe(false);
    expect(h.clock.intervals()).toHaveLength(0);
    setSpy.mockRestore();

    h.routes.push(tokenRoute());
    auth = h.build();
    const realSet = h.secrets.set.bind(h.secrets);
    const deleteSpy = vi.spyOn(h.secrets, 'delete');
    vi.spyOn(h.secrets, 'set').mockImplementation(async (plaintext, ref, o) => {
      const out = await realSet(plaintext, ref, o);
      await auth.cancelSignIn(); // the user hits Cancel exactly as the keychain write lands
      return out;
    });
    await auth.signIn();
    await h.callback().catch(() => undefined);
    await vi.waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.logged(/cancelled while the account was being saved/)).toBe(true));
    expect(auth.status()).toEqual({ state: 'signed-out' });
    expect(fs.existsSync(h.file)).toBe(false);
    expect(Object.keys(h.secretsFile())).toHaveLength(0);
  });
});

describe('credential ownership races', () => {
  it.each([0, 10 * DAY])('signing out during a token read rejects it without any request (expiry %s)', async (expiresInMs) => {
    const ref = await h.seed({ expiresInMs });
    const raw = await h.secrets.get(ref);
    const gate = gated<string | null>();
    vi.spyOn(h.secrets, 'get').mockReturnValueOnce(gate.promise);
    const auth = h.build({ pollUsage: false });
    const pending = auth.accessToken().then(() => 'usable', () => 'rejected');
    await auth.signOut();
    gate.resolve(raw);
    expect(await pending).toBe('rejected');
    expect(h.calls).toHaveLength(0);
  });

  it.each([200, 401])('a new sign-in during a token read cannot refresh or delete the new account (%s)', async (status) => {
    const ref = await h.seed({ expiresInMs: 0 });
    const raw = await h.secrets.get(ref);
    const gate = gated<string | null>();
    vi.spyOn(h.secrets, 'get').mockReturnValueOnce(gate.promise);
    const auth = h.build({ pollUsage: false });
    const pending = auth.accessToken().then(() => 'usable', () => 'rejected');
    await h.signedIn(auth);
    const account = fs.readFileSync(h.file, 'utf8');
    const secrets = h.secretsFile();
    h.routes.push(tokenRoute({ refreshStatus: status === 401 ? 401 : undefined }));
    gate.resolve(raw);
    expect(await pending).toBe('rejected');
    expect(h.callsTo(CHATGPT_TOKEN_URL, 'refresh_token')).toHaveLength(0);
    expect(fs.readFileSync(h.file, 'utf8')).toBe(account);
    expect(h.secretsFile()).toEqual(secrets);
  });

  it('sign-out waits for a paused sign-in write, or a paused token refresh write, and leaves nothing behind', async () => {
    // (a) a callback whose secret write is paused
    let auth = h.build({ pollUsage: false });
    let paused = pauseNextSet();
    await auth.signIn();
    const outcome = auth.waitForSignIn();
    const callback = h.callback().catch(() => undefined);
    await paused.entered;
    let done = false;
    let stopped = auth.signOut().then(() => { done = true; });
    await callback;
    const earlyA = done;
    paused.release();
    await stopped;
    expect(earlyA).toBe(false);
    expect(await outcome).toBe('cancelled');
    expect(h.secretsFile()).toEqual({});
    expect(fs.existsSync(h.file)).toBe(false);

    // (b) a refresh whose write-back is paused
    await h.seed({ expiresInMs: 0 });
    auth = h.build({ pollUsage: false });
    paused = pauseNextSet();
    const pending = auth.accessToken().then(() => 'usable', () => 'rejected');
    await paused.entered;
    done = false;
    stopped = auth.signOut().then(() => { done = true; });
    const deletion = vi.spyOn(h.secrets, 'delete');
    // settle: nothing may finish or delete while the write is still paused
    await settle();
    expect(done).toBe(false);
    expect(deletion).not.toHaveBeenCalled();
    paused.release();
    await stopped;
    expect(await pending).toBe('rejected');
    expect(h.secretsFile()).toEqual({});
    expect(fs.existsSync(h.file)).toBe(false);
  });

  it('sign-out stays possible with the keychain locked, and a refresh finishing after sign-out is thrown away', async () => {
    const ref = await h.seed();
    const auth = h.build({ pollUsage: false });
    vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(false);
    expect(await auth.signOut()).toBe(true);
    expect(auth.isSignedIn()).toBe(false);
    expect(h.secrets.has(ref)).toBe(false);
    vi.restoreAllMocks();

    const gate = gated();
    h.routes.push(tokenRoute({ refreshGate: gate.promise }));
    await h.seed({ expiresInMs: 1000 });
    const again = h.build();
    const pending = again.accessToken();
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_TOKEN_URL, 'refresh_token')).toHaveLength(1));
    await again.signOut();
    gate.resolve();
    await expect(pending).rejects.toThrow(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    await settle();
    expect(Object.keys(h.secretsFile())).toHaveLength(0);
    expect(fs.existsSync(h.file)).toBe(false);
  });
});

describe('the saved account when the app starts', () => {
  it('a signed-in file polls at once and then every five minutes; the kill switch makes no request at all but still reads the account', async () => {
    await h.seed();
    const auth = h.build();
    expect(auth.status()).toMatchObject({ state: 'signed-in', email: 'd@example.com', plan: 'plus' });
    expect(h.clock.intervals()).toHaveLength(1);
    expect(h.clock.allUnrefed()).toBe(true);
    await h.clock.advance(0);
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_USAGE_URL)).toHaveLength(1));
    await h.clock.advance(USAGE_POLL_MS);
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_USAGE_URL)).toHaveLength(2));
    await vi.waitFor(() => expect(auth.usageForStatus()?.five_hour?.utilization).toBe(12));
    expect(h.logs.filter((l) => /usage poll/.test(l.message))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8'))).not.toHaveProperty('credentialEpoch');
    expect(auth.signedInAccount().credentialEpoch).toBe('legacy');

    // The switch must never sign anyone out: no timer, no usage request, and so no token refresh that could delete the secret.
    h.calls.length = 0;
    const off = h.build({ pollUsage: false });
    expect(off.isSignedIn()).toBe(true);
    await off.dispose();
    await auth.dispose();
    const quiet = h.build({ pollUsage: false });
    const intervalsBefore = h.clock.intervals().length;
    await h.clock.advance(USAGE_POLL_MS * 3);
    expect(h.calls.filter((c) => c.url === CHATGPT_USAGE_URL)).toHaveLength(0);
    expect(h.clock.intervals().length).toBe(intervalsBefore);
    expect(quiet.status()).toMatchObject({ state: 'signed-in' });
    expect(fs.existsSync(h.file)).toBe(true);
  });

  it('a copied userData (file but no secret) reads signed out, and a blocked file reads blocked with the verbatim reason — neither polls', async () => {
    await h.seed({ withoutSecret: true });
    const copied = h.build();
    expect(copied.status()).toEqual({ state: 'signed-out' });
    expect(copied.isSignedIn()).toBe(false);
    expect(() => copied.signedInAccount()).toThrow(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    await expect(copied.accessToken()).rejects.toThrow(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    expect(h.clock.intervals()).toHaveLength(0);

    const reason = 'Your workspace admin has disabled Codex.';
    await h.seed({ blocked: { reason, at: new Date(T0).toISOString() } });
    const blocked = h.build();
    expect(blocked.status()).toEqual({ state: 'blocked', email: 'd@example.com', reason });
    expect(blocked.isSignedIn()).toBe(false);
    expect(() => blocked.signedInAccount()).toThrow(reason);
    expect(h.clock.intervals()).toHaveLength(0);
  });

  it('sign-out deletes the secret BEFORE the file, stops the poll and drops the caches', async () => {
    const ref = await h.seed();
    const auth = h.build();
    const order: string[] = [];
    const realDelete = h.secrets.delete.bind(h.secrets);
    vi.spyOn(h.secrets, 'delete').mockImplementation(async (r, o) => {
      order.push(`secret-deleted(file-still-there=${fs.existsSync(h.file)})`);
      return realDelete(r, o);
    });
    expect(await auth.signOut()).toBe(true);
    expect(order).toEqual(['secret-deleted(file-still-there=true)']);
    expect(h.secrets.has(ref)).toBe(false);
    expect(fs.existsSync(h.file)).toBe(false);
    expect(auth.status()).toEqual({ state: 'signed-out' });
    expect(auth.usageForStatus()).toBeNull();
    expect(await auth.models()).toEqual([]);
    expect(h.clock.intervals()).toHaveLength(0);
  });

  it('usage windows whose reset has passed are dropped — five_hour, seven_day and other — and nothing live means null', async () => {
    const past = new Date(T0 - 1000).toISOString();
    const future = new Date(T0 + HOUR).toISOString();
    await h.seed({ usage: { five_hour: { utilization: 90, resets_at: past }, seven_day: { utilization: 40, resets_at: future }, other: [{ utilization: 100, resets_at: past, minutes: 43200 }, { utilization: 5, resets_at: future, minutes: 43200 }], at: past } });
    const auth = h.build({ pollUsage: false });
    expect(auth.usageForStatus()).toEqual({ seven_day: { utilization: 40, resets_at: future }, other: [{ utilization: 5, resets_at: future, minutes: 43200 }] });
    expect(auth.status()).toMatchObject({ state: 'signed-in', usage: { seven_day: { utilization: 40 } } });
    h.clock.now = T0 + 2 * HOUR;
    expect(auth.usageForStatus()).toBeNull();
  });

  it('a temporary decrypt failure keeps the account and recovers on the same instance; unreadable saved tokens are not a sign-out', async () => {
    const ref = await h.seed();
    const auth = h.build({ pollUsage: false });
    const account = fs.readFileSync(h.file, 'utf8');
    const ciphertext = h.secretsFile();
    const decrypt = vi.spyOn(safeStorage, 'decryptString').mockImplementation(() => { throw new Error(MARK); });
    await expect(auth.accessToken()).rejects.toThrow();
    expect(auth.isSignedIn()).toBe(true);
    expect(fs.readFileSync(h.file, 'utf8')).toBe(account);
    expect(h.secretsFile()).toEqual(ciphertext);
    decrypt.mockRestore();
    expect(await auth.accessToken()).toContain(MARK);

    for (const raw of ['not-json', '{"access_token":"private-marker"}']) {
      await h.secrets.set(raw, ref);
      const broken = h.build({ pollUsage: false });
      await expect(broken.accessToken()).rejects.toThrow();
      expect(broken.isSignedIn()).toBe(true);
      expect(await h.secrets.get(ref)).toBe(raw);
    }
  });

  it('writes retry a held lock five times, then fail with a message a person can read', async () => {
    await h.seed();
    const auth = h.build();
    h.codex(403, { error: { message: 'No Codex access.' } });
    const lock = vi.mocked(mutateFileUnderLock);
    lock.mockClear();
    lock.mockResolvedValue(false);
    try {
      await expect(auth.fetch()(CODEX_URL, { method: 'POST', body: '{}' })).rejects.toThrow(CHATGPT_LOCK_HELD_MESSAGE);
      expect(lock).toHaveBeenCalledTimes(5);
    } finally {
      const actual = await vi.importActual<typeof import('../src/main/artifacts/cas-write')>('../src/main/artifacts/cas-write');
      lock.mockImplementation(actual.mutateFileUnderLock);
    }
  });
});

describe('keeping the token fresh', () => {
  it('uses the stored token while 5+ minutes remain; below that one shared refresh writes the new pair back', async () => {
    await h.seed({ expiresInMs: 6 * 60 * 1000 });
    expect(await h.build({ pollUsage: false }).accessToken()).toContain(`${MARK}-seed`);
    expect(h.callsTo(CHATGPT_TOKEN_URL, 'refresh_token')).toHaveLength(0);

    const ref = await h.seed({ expiresInMs: 4 * 60 * 1000 });
    const auth = h.build({ pollUsage: false });
    const [a, b] = await Promise.all([auth.accessToken(), auth.accessToken()]);
    const refreshes = h.callsTo(CHATGPT_TOKEN_URL, 'refresh_token');
    expect(refreshes).toHaveLength(1);
    expect(new URLSearchParams(String(refreshes[0].init.body)).get('refresh_token')).toBe(`rt-seed-${MARK}`);
    expect(a).toBe(b);
    const stored = JSON.parse((await h.secrets.get(ref))!);
    expect(stored.access_token).toBe(a);
    expect(stored.refresh_token).toMatch(/^rt-r/);
    expect(stored.expires_at).toBe(h.clock.now + 864000 * 1000);
    expect(await auth.accessToken()).toBe(a);
    expect(h.callsTo(CHATGPT_TOKEN_URL, 'refresh_token')).toHaveLength(1);
  });

  it.each([401, 400])('a renewal refused with %s signs out and reads "expired"; a network failure keeps the account', async (status) => {
    h.routes.push(tokenRoute({ refreshStatus: status }));
    const ref = await h.seed({ expiresInMs: 1000 });
    const auth = h.build();
    await expect(auth.accessToken()).rejects.toThrow(CHATGPT_SIGN_IN_EXPIRED_MESSAGE);
    expect(h.secrets.has(ref)).toBe(false);
    expect(fs.existsSync(h.file)).toBe(false);
    expect(auth.status()).toEqual({ state: 'signed-out', expired: true });
    expect(h.clock.intervals()).toHaveLength(0);
    // A deliberate sign-out is not an expiry.
    await h.seed();
    const other = h.build({ pollUsage: false });
    await other.signOut();
    expect(other.status()).toEqual({ state: 'signed-out' });

    h.routes.push([CHATGPT_TOKEN_URL, () => { throw new TypeError('fetch failed: ENOTFOUND auth.openai.com'); }]);
    const keptRef = await h.seed({ expiresInMs: 1000 });
    const offline = h.build();
    await expect(offline.accessToken()).rejects.toThrow('ENOTFOUND auth.openai.com');
    expect(h.secrets.has(keptRef)).toBe(true);
    expect(offline.status()).toMatchObject({ state: 'signed-in' });
    expect(JSON.stringify(h.logs)).not.toContain(MARK);
  });
});

describe('model requests through fetch()', () => {
  it('replaces the placeholder authorization with exactly the live token, and follows a changed stored token', async () => {
    const ref = await h.seed();
    const auth = h.build();
    h.codex();
    const f = auth.fetch();
    const first = await auth.accessToken();
    await f(CODEX_URL, { method: 'POST', headers: { authorization: 'Bearer chatgpt', 'chatgpt-account-id': 'acct-1' }, body: '{"a":1}' });
    const hdr = h.sent(0);
    expect(hdr.get('authorization')).toBe(`Bearer ${first}`);
    expect(hdr.get('authorization')).not.toContain(',');
    expect(hdr.get('chatgpt-account-id')).toBe('acct-1');
    expect(JSON.stringify([...hdr.entries()])).not.toContain('Bearer chatgpt');

    const blob = JSON.parse((await h.secrets.get(ref))!);
    blob.access_token = accessJwt({ marker: `${MARK}-second` });
    await h.secrets.set(JSON.stringify(blob), ref);
    await f(CODEX_URL, { method: 'POST', headers: { authorization: 'Bearer chatgpt' }, body: '{}' });
    expect(h.sent(1).get('authorization')).toBe(`Bearer ${blob.access_token}`);
    // The account header is added even when the caller did not send one.
    expect(h.sent(1).get('chatgpt-account-id')).toBe('acct-1');
  });

  it('refuses before the network when signed out, or when bound to an earlier account generation', async () => {
    await expect(h.build().fetch()(CODEX_URL, { method: 'POST', body: '{}' })).rejects.toThrow(CHATGPT_SIGN_IN_REQUIRED_MESSAGE);
    expect(h.calls).toHaveLength(0);
    await h.seed();
    const auth = h.build();
    h.codex();
    const live = auth.signedInAccount();
    const stale = { ...live, accountId: 'account-a', authGeneration: live.authGeneration - 1 };
    await expect(auth.fetch(stale)(CODEX_URL, { method: 'POST', body: '{}' })).rejects.toThrow();
    expect(h.callsTo(CODEX_URL)).toHaveLength(0);
  });

  it('a 401 refreshes once and re-sends the SAME body with the new token; a second 401 signs out as expired', async () => {
    await h.seed();
    const auth = h.build({ pollUsage: false });
    let n = 0;
    h.routes.push([CODEX_URL, () => (++n === 1 ? json(401, {}) : json(200, { ok: true }))]);
    const body = JSON.stringify({ model: 'gpt-5.5', input: 'hi', stream: true });
    const res = await auth.fetch()(CODEX_URL, { method: 'POST', headers: { authorization: 'Bearer chatgpt' }, body });
    expect(res.status).toBe(200);
    expect(h.calls.map((c) => c.url)).toEqual([CODEX_URL, CHATGPT_TOKEN_URL, CODEX_URL]);
    expect(h.callsTo(CODEX_URL).map((c) => c.init.body)).toEqual([body, body]);
    expect(h.sent(0).get('authorization')).toContain(`${MARK}-seed`);
    expect(h.sent(1).get('authorization')).toContain(`${MARK}-r`);
    expect(auth.status()).toMatchObject({ state: 'signed-in' });

    const ref = await h.seed();
    const doomed = h.build({ pollUsage: false });
    h.codex(401, { error: { message: 'nope' } });
    h.calls.length = 0;
    await expect(doomed.fetch()(CODEX_URL, { method: 'POST', body: '{}' })).rejects.toThrow(CHATGPT_SIGN_IN_EXPIRED_MESSAGE);
    expect(h.callsTo(CHATGPT_TOKEN_URL, 'refresh_token')).toHaveLength(1);
    expect(h.secrets.has(ref)).toBe(false);
    expect(doomed.status()).toEqual({ state: 'signed-out', expired: true });
  });

  it('a 403 marks the account blocked with OpenAI\'s reason and stops the poll; sign-out then clears it', async () => {
    await h.seed();
    const auth = h.build();
    expect(h.clock.intervals()).toHaveLength(1);
    const reason = 'Codex is not available on your workspace. Ask an admin to enable it.';
    h.codex(403, { error: { message: reason, code: 'forbidden' } });
    const err = await auth.fetch()(CODEX_URL, { method: 'POST', body: '{}' }).catch((e: Error) => e) as Error;
    expect(err.message).toBe(reason);
    // A status field would make the AI SDK retry or re-word it.
    for (const k of ['statusCode', 'status', 'code']) expect(err).not.toHaveProperty(k);
    expect(auth.status()).toEqual({ state: 'blocked', email: 'd@example.com', reason });
    expect(() => auth.signedInAccount()).toThrow(reason);
    expect(h.clock.intervals()).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(h.file, 'utf8')).blocked.reason).toBe(reason);
    await auth.signOut();
    expect(auth.status()).toEqual({ state: 'signed-out' });
  });

  it('a 429 plan limit names the window whose reset matches and sets it to 100% — 5-hour, or the free plan\'s 30-day one', async () => {
    await h.seed();
    const auth = h.build({ pollUsage: false });
    const resetsAtMs = T0 + 90 * 60 * 1000;
    h.codex(429, { error: { code: 'usage_limit_reached', message: 'You have hit your usage limit.', resets_at: Math.round(resetsAtMs / 1000) } });
    const err = await auth.fetch()(CODEX_URL, { method: 'POST', body: '{}' }).catch((e: Error) => e) as Error;
    expect(err.message).toBe(chatGptLimitMessage('5-hour', new Date(resetsAtMs).toISOString()));
    expect(err).not.toHaveProperty('statusCode');
    expect(auth.usageForStatus()).toEqual({ five_hour: { utilization: 100, resets_at: new Date(resetsAtMs).toISOString() } });
    expect(auth.status()).toMatchObject({ state: 'signed-in' });

    const reset = new Date(T0 + 20 * DAY).toISOString();
    await h.seed({ usage: { other: [{ utilization: 97, resets_at: reset, minutes: 43200 }], at: new Date(T0).toISOString() } });
    const free = h.build({ pollUsage: false });
    h.codex(429, { error: { code: 'usage_limit_reached', resets_at: Math.round(Date.parse(reset) / 1000) } });
    const err2 = await free.fetch()(CODEX_URL, { method: 'POST', body: '{}' }).catch((e: Error) => e) as Error;
    expect(err2.message).toBe(chatGptLimitMessage('30-day', reset));
    expect(free.usageForStatus()).toEqual({ other: [{ utilization: 100, resets_at: reset, minutes: 43200 }] });
  });

  it('a burst 429 that is not a plan limit comes back untouched with a readable body', async () => {
    await h.seed();
    const auth = h.build({ pollUsage: false });
    h.codex(429, { error: { type: 'rate_limit_error', message: 'Slow down, 20 requests per minute.' } }, { 'retry-after': '3' });
    const res = await auth.fetch()(CODEX_URL, { method: 'POST', body: '{}' });
    expect(res.status).toBe(429);
    expect(res.bodyUsed).toBe(false);
    expect((await res.json()).error.message).toBe('Slow down, 20 requests per minute.');
    expect(auth.status()).toMatchObject({ state: 'signed-in' });
  });

  it('x-codex headers on any reply refresh the usage bars and plan, and the usage poll they trigger is debounced to once a minute', async () => {
    await h.seed();
    const auth = h.build();
    const resetAt = Math.round((T0 + 2 * HOUR) / 1000);
    h.codex(200, { ok: true }, {
      'x-codex-primary-used-percent': '42', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String(resetAt),
      'x-codex-secondary-used-percent': '7', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-after-seconds': '86400',
      'x-codex-plan-type': 'pro',
    });
    await h.clock.advance(0);
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_USAGE_URL)).toHaveLength(1));
    const f = auth.fetch();
    for (let i = 0; i < 3; i++) await f(CODEX_URL, { method: 'POST', body: '{}' });
    expect(auth.usageForStatus()).toEqual({
      five_hour: { utilization: 42, resets_at: new Date(resetAt * 1000).toISOString() },
      seven_day: { utilization: 7, resets_at: new Date(T0 + DAY).toISOString() },
    });
    expect(auth.status()).toMatchObject({ plan: 'pro' });
    expect(h.callsTo(CHATGPT_USAGE_URL)).toHaveLength(1);
    await h.clock.advance(USAGE_DEBOUNCE_MS - 1);
    expect(h.callsTo(CHATGPT_USAGE_URL)).toHaveLength(1);
    await h.clock.advance(1);
    await vi.waitFor(() => expect(h.callsTo(CHATGPT_USAGE_URL)).toHaveLength(2));
    expect(h.clock.allUnrefed()).toBe(true);
  });

  it('request diagnostics see every real send (a 401 resend too) without touching bytes or leaking the body, and keep missing-vs-zero cache usage apart', async () => {
    await h.seed();
    const auth = h.build({ pollUsage: false });
    const rows: any[] = [];
    const d = new ChatGptRequestDiagnostics({ directory: h.dir, write: async (row) => { rows.push(row); } });
    let n = 0;
    h.routes.push([CODEX_URL, () => json(++n === 1 ? 401 : 200, {})]);
    const body = '{"model":"gpt-5","input":[{"content":"PRIVATE_BODY"}]}';
    await withChatGptRequest('session', 'chat', () => bindChatGptRequest(d, 'session', async (context) => {
      await auth.fetch()(CODEX_URL, { method: 'POST', body });
      d.finish(context.attemptId, 'success');
    }));
    await d.flush();
    expect(rows).toHaveLength(2);
    expect(rows[0].outcome).toBe('failed');
    expect(rows[1]).toMatchObject({ resendParentId: rows[0].attemptId, logicalStepId: rows[0].logicalStepId, change: 'identical', outcome: 'success' });
    expect(h.callsTo(CODEX_URL).map((c) => c.init.body)).toEqual([body, body]);
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_BODY');

    // Through the real SDK: the first reply omits cached-token detail, the second reports zero.
    rows.length = 0;
    let m = 0;
    h.routes.push([CODEX_URL, () => {
      const usage = { input_tokens: 100, output_tokens: 1, total_tokens: 101, ...(m++ ? { input_tokens_details: { cached_tokens: 0 } } : {}) };
      const events = [
        { type: 'response.created', response: { id: 'r', model: 'gpt-5', created_at: 1 } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [] } },
        { type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index: 0, delta: 'ok' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] } },
        { type: 'response.completed', response: { id: 'r', status: 'completed', usage } },
      ];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }]);
    const provider = createOpenAI({ apiKey: 'placeholder', baseURL: CHATGPT_CODEX_BASE_URL, fetch: auth.fetch() });
    const model = wrapLanguageModel({ model: provider.responses('gpt-5'), middleware: chatGptMiddleware('session', d) });
    for (let i = 0; i < 2; i++) await withChatGptRequest('session', 'chat', () => streamText({ model, prompt: 'PRIVATE_INPUT' })).consumeStream();
    await d.flush();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ purpose: 'chat', outcome: 'success', inputTokens: 100, cacheDetailPresent: false, cachedInputTokens: null });
    expect(rows[1]).toMatchObject({ change: 'identical', cacheDetailPresent: true, cachedInputTokens: 0 });
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_INPUT');
  });
});

describe('experiment request guard (dev profile only)', () => {
  const ADDR = 'http://127.0.0.1:32123';

  it('reserves with one bodyless loopback POST, fails closed on refusal or no answer, and rejects any address that is not plain loopback', async () => {
    const ok = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await createExperimentRequestGuard(ADDR, ok)();
    expect(ok).toHaveBeenCalledOnce();
    expect(ok).toHaveBeenCalledWith(`${ADDR}/reserve`, { method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
    await expect(createExperimentRequestGuard(ADDR, vi.fn(async () => new Response(null, { status: 429 })) as unknown as typeof fetch)()).rejects.toThrow(/ceiling/);
    await expect(createExperimentRequestGuard(ADDR, vi.fn(async () => { throw new Error('PRIVATE_HEADER'); }) as unknown as typeof fetch)()).rejects.toThrow(/unavailable/);
    await expect(createExperimentRequestGuard(ADDR, vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch)()).rejects.toThrow(/unavailable/);
    for (const url of ['', 'https://127.0.0.1:1234', 'http://127.0.0.1.evil:1234', 'http://127.0.0.1:1234/other']) {
      expect(() => createExperimentRequestGuard(url)).toThrow();
    }
  });

  it('is enabled only in a dev, unpackaged, opted-in luna-eval profile; the installed app ignores the opt-in', () => {
    expect(experimentGuardForProfile('luna-eval', false, undefined, undefined, undefined)).toBeUndefined();
    expect(() => experimentGuardForProfile(undefined, false, '1', ADDR, vi.fn())).toThrow();
    expect(experimentGuardForProfile('luna-eval', true, '1', ADDR, vi.fn())).toBeUndefined();
    expect(experimentGuardForProfile('x/../youcoded', true, '1', ADDR, vi.fn())).toBeUndefined();
    expect(() => experimentGuardForProfile('luna-eval', false, '1', undefined, vi.fn())).toThrow();
    expect(experimentGuardForProfile('luna-eval', false, '1', ADDR, vi.fn())).toBeTypeOf('function');
    // A profile is a path component in main.ts: aliases and traversal must never reach the built app's state directory.
    for (const unsafe of ['dev', 'x/../youcoded', '../youcoded', 'luna-eval/..', 'luna-eval\\..\\youcoded']) {
      expect(() => experimentGuardForProfile(unsafe, false, '1', ADDR, vi.fn())).toThrow();
    }
  });

  it('refuses the second model request before dispatch, including the silent 401 resend', async () => {
    await h.seed();
    let reservations = 0;
    const guard = async () => { if (++reservations > 1) throw new Error('Experiment request ceiling reached'); };
    const auth = h.build({ pollUsage: false, beforeModelRequest: guard });
    h.codex();
    const send = auth.fetch();
    await send(CODEX_URL, { method: 'POST', body: '{}' });
    await expect(send(CODEX_URL, { method: 'POST', body: '{}' })).rejects.toThrow('ceiling');
    expect(reservations).toBe(2);
    expect(h.callsTo(CODEX_URL)).toHaveLength(1);

    reservations = 0;
    h.codex(401, {});
    h.calls.length = 0;
    await expect(send(CODEX_URL, { method: 'POST', body: '{}' })).rejects.toThrow('ceiling');
    expect(reservations).toBe(2);
    expect(h.callsTo(CODEX_URL)).toHaveLength(1);
  });

  // The cross-process rig (scripts/luna/request-gate.test.mjs in the workspace) runs this one file with its own env.
  it.skipIf(process.env.LUNA_FAKE_INTEGRATION !== '1')('cross-process Luna transport fixture', async () => {
    await h.seed();
    const auth = h.build({ pollUsage: false, beforeModelRequest: createExperimentRequestGuard(process.env.LUNA_GUARD_URL ?? '') });
    h.codex(200, {});
    const send = auth.fetch();
    if (process.env.LUNA_FAKE_EXPECT === 'allow') {
      expect((await send(CODEX_URL, { method: 'POST', body: 'PRIVATE_PROMPT' })).status).toBe(200);
      expect(h.callsTo(CODEX_URL)).toHaveLength(1);
    } else {
      const failure = process.env.LUNA_FAKE_EXPECT === 'down' ? /guard unavailable/ : /ceiling reached/;
      await expect(send(CODEX_URL, { method: 'POST', body: 'PRIVATE_PROMPT' })).rejects.toThrow(failure);
      expect(h.callsTo(CODEX_URL)).toHaveLength(0);
    }
  });
});

describe('the model list', () => {
  const cachedRows = [{ id: 'gpt-cached', providerId: 'chatgpt', label: 'Cached', supportsTools: true }];

  it('is cache-first: a stale stamp answers at once and refreshes in the background; a fresh stamp makes no request; a refusal keeps the cache', async () => {
    const never = deferred<Response>();
    h.routes.push([chatGptModelsUrl(APP_VERSION), () => never.promise]);
    await h.seed({ models: { rows: cachedRows, at: new Date(T0 - 2 * HOUR).toISOString() } });
    const auth = h.build({ pollUsage: false });
    // Would hang forever if it waited on the network.
    expect(await auth.models()).toEqual(cachedRows);
    await vi.waitFor(() => expect(h.callsTo(chatGptModelsUrl(APP_VERSION))).toHaveLength(1));
    const m = h.callsTo(chatGptModelsUrl(APP_VERSION))[0].init.headers as Record<string, string>;
    expect(m['chatgpt-account-id']).toBe('acct-1');
    expect(m.authorization).toMatch(/^Bearer /);
    expect(await auth.models()).toEqual(cachedRows);
    expect(h.callsTo(chatGptModelsUrl(APP_VERSION))).toHaveLength(1);
    never.resolve(json(200, MODELS_BODY));
    await vi.waitFor(async () => expect(await auth.models()).toEqual([expect.objectContaining({ id: 'gpt-5.5' })]));

    h.calls.length = 0;
    await h.seed({ models: { rows: cachedRows, at: new Date(T0 - 10 * 60 * 1000).toISOString() } });
    const fresh = h.build({ pollUsage: false });
    expect(await fresh.models()).toEqual(cachedRows);
    // settle: a fresh stamp must trigger no request at all
    await settle();
    expect(h.callsTo(chatGptModelsUrl(APP_VERSION))).toHaveLength(0);
    expect(await h.build({ userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'yc-chatgpt-empty-')) }).models()).toEqual([]);

    h.routes.push([chatGptModelsUrl(APP_VERSION), () => json(403, { error: { message: 'no' } })]);
    await h.seed({ models: { rows: cachedRows, at: new Date(T0 - 2 * HOUR).toISOString() } });
    const refused = h.build({ pollUsage: false });
    await refused.refreshModels();
    expect(await refused.models()).toEqual(cachedRows);
    expect(refused.status()).toMatchObject({ state: 'signed-in' });
    expect(h.logs.some((l) => l.level === 'warn' && /manifest refused/.test(l.message))).toBe(true);
  });
});

// WHY source-read: main.ts boots Electron and cannot run in a unit test. ChatGptAuth's own gate is tested above; what only
// main.ts decides is that the kill switch and the experiment guard reach it, in a safe order.
describe('main.ts wiring (source-read)', () => {
  const main = readStripped(path.join(__dirname, '..', 'src', 'main', 'main.ts'));
  const raw = fs.readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8');

  it('YOUCODED_CHATGPT=0 gates the usage poll (an ungated poll would sign the user out) and the late sign-in path', () => {
    expect(main).toMatch(/const chatgptEnabled\s*=\s*process\.env\.YOUCODED_CHATGPT\s*!==\s*'0'/);
    expect(main).toMatch(/pollUsage:\s*chatgptEnabled/);
    expect(main).toMatch(/chatgptAuth:\s*chatgptEnabled\s*\?\s*chatgptAuth\s*:\s*null/);
  });

  it('the experiment guard is validated before userData is set, cleared unless active, and the built app\'s identity is not read under it', () => {
    const validation = raw.indexOf('const LUNA_REQUEST_GUARD = experimentGuardForProfile(');
    expect(validation).toBeGreaterThan(0);
    expect(validation).toBeLessThan(raw.indexOf("app.setPath('userData'"));
    expect(validation).toBeLessThan(raw.indexOf("const BUILT_APP_USER_DATA = app.getPath('userData')"));
    const clear = raw.indexOf('if (!LUNA_REQUEST_GUARD) delete process.env.YOUCODED_LUNA_EXPERIMENT;');
    expect(clear).toBeGreaterThan(validation);
    expect(clear).toBeLessThan(raw.indexOf('void app.whenReady().then('));
    expect(raw).toContain('machineIdentity = LUNA_REQUEST_GUARD ? null : getMachineIdentity(BUILT_APP_USER_DATA)');
  });
});
