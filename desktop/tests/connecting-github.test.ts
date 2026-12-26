import { describe, test, expect, vi, afterEach } from 'vitest';
import { createGithubConnect, disconnectGithub, type GithubConnectDeps } from '../src/main/github-connect';
import { setGithubClient } from '../src/main/github-client';

// The connect flow runs a DETACHED background chain (poll, login, detect) that reports once through emitDone.
// Every github-auth step is faked, so no network, no spawn and no real time are involved.

type Done = { ok: boolean; login?: string; error?: string };

// Built from pieces so no real-looking token sits in the source.
const SECRET = 'gho_' + 'supersecret' + 'token_should_never_leak';

const flow: GithubConnectDeps['startDeviceFlow'] = async () => ({
  deviceCode: 'device-code-123', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device',
  expiresAt: Date.now() + 900_000, interval: 5,
});

/** Run one connect to its end with the given fakes; reports what was emitted, what each destination received and whether the app was brought back. */
async function connect(over: Partial<GithubConnectDeps> = {}) {
  const calls: Done[] = [];
  const seen = { stored: undefined as { token: string; login?: string } | undefined, ghToken: undefined as string | undefined };
  const onConnected = vi.fn();
  const deps: GithubConnectDeps = {
    startDeviceFlow: flow,
    pollForToken: async () => ({ token: SECRET }),
    completeLogin: async (t) => { seen.ghToken = t; },
    storeToken: async (token, login) => { seen.stored = { token, login }; },
    fetchLogin: async () => 'octocat',
    detectGh: async () => ({ installed: false, authed: false }),
    onConnected,
    ...over,
  };
  const gc = createGithubConnect((p) => calls.push(p), deps);
  const start = await gc.start();
  await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
  return { calls, payload: calls[0], seen, onConnected, start, gc };
}

describe('connecting a GitHub account', () => {
  afterEach(() => { setGithubClient(null); vi.restoreAllMocks(); });

  test('the sign-in screen gets the code and link to show, and never the internal device code', async () => {
    const { start } = await connect();
    expect(start).toEqual({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: expect.any(Number) });
    expect(JSON.stringify(start)).not.toContain('device-code-123');
  });

  // The app's own token store is primary and gh is best effort: only BOTH destinations failing fails the connect.
  // Whatever happens, the token reaches only those two destinations: never the reported result, never the console.
  const outcomes: Array<[string, Partial<GithubConnectDeps>, Done, { app: boolean; gh: boolean; back: boolean }]> = [
    ['both destinations take the token', {}, { ok: true, login: 'octocat' }, { app: true, gh: true, back: true }],
    ['no gh on the machine: the app store alone carries it', { completeLogin: async () => { throw new Error('gh auth login failed to start'); } },
      { ok: true, login: 'octocat' }, { app: true, gh: false, back: true }],
    ['the app store fails but gh logs in', { storeToken: async () => { throw new Error('keychain unavailable'); } },
      { ok: true, login: 'octocat' }, { app: false, gh: true, back: true }],
    ['the web lookup stays silent: gh names the account', { fetchLogin: async () => undefined, detectGh: async () => ({ installed: true, authed: true, login: 'ghuser' }) },
      { ok: true, login: 'ghuser' }, { app: true, gh: true, back: true }],
    ['every way of learning the name fails: still connected, just unnamed', { fetchLogin: async () => { throw new Error('network'); }, detectGh: async () => { throw new Error('gh api failed'); } },
      { ok: true }, { app: true, gh: true, back: true }],
    ['both destinations fail, with messages that quote the token', {
      completeLogin: async () => { throw new Error(`gh choked on ${SECRET}`); },
      storeToken: async () => { throw new Error(`keychain rejected ${SECRET}`); },
      fetchLogin: async () => undefined,
    }, { ok: false, error: 'login-failed' }, { app: false, gh: false, back: false }],
  ];
  test.each(outcomes)('%s', async (_name, over, expected, dest) => {
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const r = await connect(over);
    expect(r.calls).toEqual([expected]);
    expect(r.seen.ghToken === SECRET).toBe(dest.gh);
    expect(r.seen.stored?.token === SECRET).toBe(dest.app);
    // The login is recorded next to the stored token so "Connected as X" needs no network call.
    if (dest.app && expected.login === 'octocat') expect(r.seen.stored?.login).toBe('octocat');
    expect(r.onConnected).toHaveBeenCalledTimes(dest.back ? 1 : 0);
    expect(JSON.stringify(r.calls)).not.toContain(SECRET);
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain(SECRET);
  });

  test.each([['expired', 'expired'], ['denied', 'denied'], ['something odd', 'unknown'], ['network', 'network'], ['refused', 'refused']])(
    'a poll that ends with "%s" is reported as %s, saves nothing and does not pull the app forward', async (thrown, reported) => {
      const completeLogin = vi.fn(async () => {});
      const storeToken = vi.fn(async () => {});
      const r = await connect({ pollForToken: async () => { throw new Error(thrown); }, completeLogin, storeToken });
      expect(r.calls).toEqual([{ ok: false, error: reported }]);
      expect(completeLogin).not.toHaveBeenCalled();
      expect(storeToken).not.toHaveBeenCalled();
      expect(r.onConnected).not.toHaveBeenCalled();
    });

  test('cancelling stops the wait, reports cancelled once, and cancelling after success changes nothing', async () => {
    // Realistic poll: rejects 'cancelled' when the signal aborts.
    const pollForToken: GithubConnectDeps['pollForToken'] = (_dc, opts) => new Promise((_res, reject) => {
      opts.signal?.addEventListener('abort', () => reject(new Error('cancelled')));
    });
    const calls: Done[] = [];
    const gc = createGithubConnect((p) => calls.push(p), { startDeviceFlow: flow, pollForToken });
    await gc.start();
    gc.cancel();
    await vi.waitFor(() => expect(calls).toEqual([{ ok: false, error: 'cancelled' }]));
    gc.cancel(); // no flow running: harmless

    const done = await connect();
    done.gc.cancel(); // a late cancel must not add a second payload
    // settle: nothing more should be emitted after a finished flow.
    await new Promise((r) => setTimeout(r, 20));
    expect(done.calls).toHaveLength(1);
  });

  test('a network failure starting the flow fails start() itself and emits nothing', async () => {
    const calls: Done[] = [];
    const gc = createGithubConnect((p) => calls.push(p), { startDeviceFlow: async () => { throw new Error('network'); } });
    await expect(gc.start()).rejects.toThrow('network');
    // settle: no background chain should have run.
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(0);
  });

  test('starting again replaces the first flow without a stray cancelled report, and the second still finishes', async () => {
    // The orchestrator is shared by desktop and remote clients: a double click must not let the aborted first flow block the second.
    const calls: Done[] = [];
    let poll: NonNullable<GithubConnectDeps['pollForToken']> = (_dc, opts) => new Promise((_res, reject) => {
      opts.signal?.addEventListener('abort', () => reject(new Error('cancelled')));
    });
    const gc = createGithubConnect((p) => calls.push(p), {
      startDeviceFlow: flow, pollForToken: (dc, opts) => poll(dc, opts),
      completeLogin: async () => {}, storeToken: async () => {}, fetchLogin: async () => 'octocat', onConnected: () => {},
    });
    await gc.start();
    poll = async () => ({ token: SECRET });
    await gc.start();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // settle: the aborted first flow must not report afterwards.
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([{ ok: true, login: 'octocat' }]);
  });

  test('disconnecting clears the stored token, and is harmless before the app has a client', async () => {
    const clearToken = vi.fn();
    setGithubClient({ clearToken } as any);
    await expect(disconnectGithub()).resolves.toEqual({ ok: true });
    expect(clearToken).toHaveBeenCalledTimes(1);
    setGithubClient(null);
    await expect(disconnectGithub()).resolves.toEqual({ ok: true });
  });
});
