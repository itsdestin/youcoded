// Connecting GitHub from the sync wizard: is GitHub's tool ready, the code-on-a-web-page sign-in, handing the token to
// the tool, and installing it. Every piece of outside I/O (fetch / exec / spawn / sleep) is injected, so nothing here
// touches the network, spawns a process or waits real time.
// Made-up tokens are built from split strings so secret scanners do not flag this file.
import { describe, test, expect } from 'vitest';
import {
  CLIENT_ID, SCOPES, detectGh, startDeviceFlow, pollForToken, completeLogin, installGh,
  type ExecFn, type FetchLike, type SpawnFn, type SpawnedProcess,
} from '../src/main/github-auth';

const TOKEN = 'gh' + 'o_' + 'made-up-token-0123456789';
const WINGET = 'winget install --id GitHub.cli -e --silent --accept-package-agreements --accept-source-agreements';
const withCode = (message: string, code: unknown) => Object.assign(new Error(message), { code });

/** exec fake: `cmd args` -> canned output, or a thrown error. An unlisted command fails the test loudly. */
function makeExec(handlers: Record<string, { stdout?: string } | { throw: unknown }>): ExecFn {
  return async (cmd, args) => {
    const key = [cmd, ...args].join(' ');
    const h = handlers[key];
    if (!h) throw new Error(`unexpected exec: ${key}`);
    if ('throw' in h) throw h.throw;
    return { stdout: h.stdout ?? '', stderr: '' };
  };
}

/** fetch fake: replies with each queued JSON body in order (an Error is thrown instead) and records every call. */
function makeFetch(payloads: unknown[]): FetchLike & { calls: Array<{ url: string; init: any }> } {
  let i = 0;
  const fn: any = async (url: string, init?: any) => {
    fn.calls.push({ url, init });
    const body = payloads[Math.min(i++, payloads.length - 1)];
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, json: async () => body };
  };
  fn.calls = [];
  return fn;
}

/** A fake `gh auth login --with-token` child: records stdin, and "exits" with `exitCode` only once stdin is closed (like gh reading EOF). */
function makeChild(exitCode: number) {
  const writes: string[] = [];
  const state = { ended: false };
  const listeners: Record<string, (arg: any) => void> = {};
  const child: SpawnedProcess = {
    // WHY stdin has `on`: a real pipe reports a broken connection (EPIPE) later, as an event the app must listen for.
    stdin: { write: (c: string) => (writes.push(c), true), end: () => { state.ended = true; setTimeout(() => listeners.close?.(exitCode), 0); }, on: () => {} },
    on: (event: string, cb: (arg: any) => void) => { listeners[event] = cb; },
  };
  const spawnFn: SpawnFn = () => child;
  return { spawnFn, writes, state };
}

describe('checking whether GitHub\'s tool is ready', () => {
  const GH = { 'gh --version': { stdout: 'gh version 2.88.0' } };
  test.each([
    ['not installed', { 'gh --version': { throw: withCode('spawn gh ENOENT', 'ENOENT') } }, { installed: false, authed: false }],
    ['installed but signed out', { ...GH, 'gh auth status': { throw: withCode('exit 1', 1) } }, { installed: true, authed: false }],
    ['signed in: the login name is read', { ...GH, 'gh auth status': { stdout: 'ok' }, 'gh api user -q .login': { stdout: 'octocat\n' } }, { installed: true, authed: true, login: 'octocat' }],
    ['signed in but the name lookup fails: still signed in', { ...GH, 'gh auth status': { stdout: 'ok' }, 'gh api user -q .login': { throw: new Error('api down') } }, { installed: true, authed: true, login: undefined }],
  ])('%s', async (_n, handlers, expected) => {
    expect(await detectGh(makeExec(handlers))).toEqual(expected);
  });

  test('never throws, whatever the machine does', async () => {
    await expect(detectGh(async () => { throw new Error('boom'); })).resolves.toEqual({ installed: false, authed: false });
  });
});

describe('signing in with a code', () => {
  test('a person gets a code, approves it on GitHub, and the token reaches the tool without leaking', async () => {
    const before = Date.now();
    const start = makeFetch([{ device_code: 'DC123', user_code: '8E15-B86D', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }]);
    const flow = await startDeviceFlow(start);
    expect(flow).toMatchObject({ deviceCode: 'DC123', userCode: '8E15-B86D', verificationUri: 'https://github.com/login/device', interval: 5 });
    expect(flow.expiresAt).toBeGreaterThanOrEqual(before + 900_000);
    expect(flow.expiresAt).toBeLessThanOrEqual(Date.now() + 900_000);
    expect(start.calls[0].url).toContain('/login/device/code');
    expect(start.calls[0].init.body).toContain(CLIENT_ID);
    expect(new URLSearchParams(start.calls[0].init.body).get('scope')).toBe(SCOPES);
    // WHY literals: these are GitHub's own public app id and the scopes the sync wizard needs; a typo silently breaks every sign-in.
    expect(CLIENT_ID).toBe('178c6fc778ccc68e1d6a');
    expect(SCOPES).toBe('repo read:org gist workflow');

    // Still waiting twice, then approved: it keeps asking, waiting the base interval before every ask.
    const poll = makeFetch([{ error: 'authorization_pending' }, { error: 'authorization_pending' }, { access_token: TOKEN }]);
    const sleeps: number[] = [];
    const token = await pollForToken(flow.deviceCode, { intervalMs: flow.interval * 1000, expiresAt: flow.expiresAt, fetchFn: poll, sleepFn: async (ms) => { sleeps.push(ms); } });
    expect(token).toEqual({ token: TOKEN });
    expect(sleeps).toEqual([5000, 5000, 5000]);
    expect(poll.calls[0].init.body).toContain('DC123');

    // The token goes to the tool on stdin, newline-terminated, and stdin is closed (otherwise gh waits forever).
    const child = makeChild(0);
    await expect(completeLogin(token.token, child.spawnFn)).resolves.toBeUndefined();
    expect(child.writes).toEqual([TOKEN + '\n']);
    expect(child.state.ended).toBe(true);
  });

  test('"slow down" backs off by five seconds, or to the interval GitHub names if that is longer', async () => {
    for (const [reply, expected] of [[{ error: 'slow_down' }, [5000, 10000]], [{ error: 'slow_down', interval: 12 }, [5000, 12000]]] as const) {
      const sleeps: number[] = [];
      await pollForToken('DC', { intervalMs: 5000, expiresAt: Date.now() + 900_000, fetchFn: makeFetch([reply, { access_token: 'x' }]), sleepFn: async (ms) => { sleeps.push(ms); } });
      expect(sleeps).toEqual(expected);
    }
  });

  test.each([
    ['the code runs out', { error: 'expired_token' }, 'expired'],
    ['the person says no', { error: 'access_denied' }, 'denied'],
    ['the network drops mid-wait', new Error('socket hang up'), 'network'],
  ])('%s: the wait ends with a distinct reason', async (_n, reply, reason) => {
    const fetchFn = makeFetch([reply]);
    await expect(pollForToken('DC', { intervalMs: 1, expiresAt: Date.now() + 900_000, fetchFn, sleepFn: async () => {} })).rejects.toThrow(reason);
  });

  test('a cancel while a request is in flight or while waiting between checks ends the sign-in as cancelled', async () => {
    const midRequest = new AbortController();
    const fetchFn: any = () => { midRequest.abort(); return Promise.reject(new Error('aborted')); };
    await expect(pollForToken('d', { intervalMs: 0, expiresAt: Date.now() + 1e6, fetchFn, sleepFn: async () => {}, signal: midRequest.signal })).rejects.toThrow('cancelled');
    const midSleep = new AbortController();
    const neverWakes = () => new Promise<void>(() => {});
    const waiting = pollForToken('d', { intervalMs: 5000, expiresAt: Date.now() + 1e6, sleepFn: neverWakes, signal: midSleep.signal });
    midSleep.abort();
    await expect(waiting).rejects.toThrow('cancelled'); // immediately, not after the wait
  });

  test('a code that already ran out, or a cancel, never touches the network', async () => {
    const controller = new AbortController();
    controller.abort();
    const base = { intervalMs: 1, sleepFn: async () => {} };
    const late = makeFetch([{ access_token: 'x' }]);
    await expect(pollForToken('DC', { ...base, expiresAt: Date.now() - 1, fetchFn: late })).rejects.toThrow('expired');
    const cancelled = makeFetch([{ access_token: 'x' }]);
    await expect(pollForToken('DC', { ...base, expiresAt: Date.now() + 900_000, fetchFn: cancelled, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(late.calls).toHaveLength(0);
    expect(cancelled.calls).toHaveLength(0);
  });

  test('a failure to even get a code is reported as a network problem', async () => {
    await expect(startDeviceFlow(async () => { throw new Error('ECONNREFUSED'); })).rejects.toThrow('network');
  });

  // GitHub answered, so the internet connection is not the thing to blame.
  test('an answer without a code, or error pages on every check, is "refused", not "network"', async () => {
    const noCode: FetchLike = async () => ({ ok: false, status: 422, json: async () => ({ error: 'unauthorized_client' }) });
    await expect(startDeviceFlow(noCode)).rejects.toThrow('refused');
    const errorPage: FetchLike = async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('<html>'); } });
    await expect(pollForToken('DC', { intervalMs: 1, expiresAt: Date.now() + 900_000, fetchFn: errorPage, sleepFn: async () => {} })).rejects.toThrow('refused');
  });

  test('a dropped request or an error page does not throw away the code being typed', async () => {
    const answers: Array<() => Promise<any>> = [
      async () => { throw new Error('socket hang up'); },
      async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('<html>'); } }),
      async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'gho_late' }) }),
    ];
    const fetchFn: FetchLike = () => answers.shift()!();
    await expect(pollForToken('DC', { intervalMs: 1, expiresAt: Date.now() + 900_000, fetchFn, sleepFn: async () => {} })).resolves.toEqual({ token: 'gho_late' });
  });

  test("an OAuth error we do not know is reported by GitHub's own code, not as a connection problem", async () => {
    const fetchFn = makeFetch([{ error: 'unsupported_grant_type' }]);
    await expect(pollForToken('DC', { intervalMs: 1, expiresAt: Date.now() + 900_000, fetchFn, sleepFn: async () => {} })).rejects.toThrow('github-error:unsupported_grant_type');
  });

  // A broken pipe arrives later as an event on the tool's input; unlistened, it would crash the app instead of failing the sign-in.
  test('a broken pipe to the tool fails the sign-in instead of going unhandled', async () => {
    const stdinListeners: Record<string, (e: Error) => void> = {};
    const child: SpawnedProcess = {
      stdin: { write: () => true, end: () => { setTimeout(() => stdinListeners['error']?.(new Error('EPIPE')), 0); }, on: (ev: string, cb: (e: Error) => void) => { stdinListeners[ev] = cb; } },
      on: () => {},
    };
    await expect(completeLogin(TOKEN, () => child)).rejects.toThrow();
  });

  test('a tool that refuses the token, or cannot start, fails without the token appearing anywhere in the error', async () => {
    const refused = makeChild(1);
    const cannotStart: SpawnFn = () => { throw new Error('spawn failed'); };
    for (const spawnFn of [refused.spawnFn, cannotStart]) {
      const err = await completeLogin(TOKEN, spawnFn).then(() => null, (e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).not.toContain(TOKEN);
      expect(String(err!.stack)).not.toContain(TOKEN);
    }
  });
});

describe('installing GitHub\'s tool', () => {
  const ENOENT = withCode('ENOENT', 'ENOENT');
  const wingetOk = async () => ({ installed: true });

  test('Windows: success, a PATH that has not caught up (restart needed), and a missing installer are three different answers', async () => {
    const ok = await installGh(makeExec({ [WINGET]: { stdout: 'ok' }, 'gh --version': { stdout: 'v' }, 'gh auth status': { throw: new Error('x') } }), wingetOk, 'win32');
    expect(ok).toEqual({ ok: true });

    const restart = await installGh(makeExec({ [WINGET]: { stdout: 'ok' }, 'gh --version': { throw: ENOENT } }), wingetOk, 'win32');
    expect(restart).toMatchObject({ ok: false, restartRequired: true });

    // With no winget nothing may run at all (the empty exec table would throw on any command).
    const noWinget = await installGh(makeExec({}), async () => ({ installed: false, error: 'winget is missing' }), 'win32');
    expect(noWinget).toEqual({ ok: false, error: 'winget is missing' });
  });

  test.each([
    ['darwin', 'brew install gh'],
    ['linux', 'github.com/cli/cli'],
  ] as const)('%s: installs for the user without sudo; when that fails it reports why and points to a manual route', async (platform, manual) => {
    let calls = 0;
    const exec = makeExec({}); // any exec at all would throw: the install goes through the injected installer only
    const ok = await installGh(exec, wingetOk, platform, async () => { calls++; return { success: true }; });
    expect(ok).toEqual({ ok: true });
    expect(calls).toBe(1);

    const failed = await installGh(exec, wingetOk, platform, async () => ({ success: false, error: 'download failed' }));
    expect(failed).toMatchObject({ ok: false, error: 'download failed' });
    expect(failed.manual).toContain(manual);
  });
});
