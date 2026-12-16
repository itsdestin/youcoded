import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient, buildAgyEnv } from '../src/main/agy/acp-client';
import { AcpRpcError, AgyProcessError } from '../src/main/agy/acp-types';
import { AgyAccount, accountFailureSentence, agyAccountLocked, type AgyAccountDeps } from '../src/main/agy/account';
import { AgyManager } from '../src/main/agy/manager';
import type { TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';

// The computer's Antigravity sign-in over the fake agy. The cancel, no-browser and signed-out answers are real recordings (agy 1.5.32,
// keyring blocked, no Google page opened). NOT observed here: `authenticate` succeeding and `logout`; their shapes are the ACP spec's
// (empty results), because running either would change the owner's real account.

const REAL = fileURLToPath(new URL('./fixtures/agy/', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-acct-'));
let counter = 0;
const clients: AgyAcpClient[] = [];
const managers: AgyManager[] = [];
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.destroyAll())); await Promise.all(clients.splice(0).map((c) => c.close())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

type Step = { dir: 'in' | 'out'; msg: Record<string, unknown> };
const out = (method: string, id?: number): Step => ({ dir: 'out', msg: { jsonrpc: '2.0', method, ...(id !== undefined ? { id } : {}) } });
const res = (id: number, result: unknown = {}): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
const fail = (id: number, code: number, message: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, error: { code, message } } });
const chunk = (text: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } } });
function script(...steps: Step[]): string {
  const file = path.join(tmp, `script-${counter++}.jsonl`);
  fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  return file;
}
const CAN_LOGOUT = { agentCapabilities: { auth: { logout: {} } } };
const signInOk = () => script(out('initialize', 1), res(1), out('authenticate', 2), res(2));
const signInWaits = () => script(out('initialize', 1), res(1), out('authenticate', 2));
const listSignedOut = () => script(out('initialize', 1), res(1), out('session/list', 2), fail(2, -32000, 'Authentication required'));
const listOk = () => script(out('initialize', 1), res(1), out('session/list', 2), res(2, { sessions: [] }));

function spawner(fixtures: string[]) {
  const logs: string[] = []; const made: AgyAcpClient[] = [];
  const make = (options: Partial<ConstructorParameters<typeof AgyAcpClient>[0]> = {}): AgyAcpClient => {
    const log = path.join(tmp, `sent-${counter++}.jsonl`); fs.writeFileSync(log, ''); logs.push(log);
    const fixture = fixtures[Math.min(made.length, fixtures.length - 1)];
    const client = new AgyAcpClient({ cwd: tmp, ...options, binaryPath: process.execPath, args: [FAKE_AGY, fixture], env: { AGY_FAKE_LOG: log }, closeGraceMs: 5000 });
    made.push(client); clients.push(client);
    return client;
  };
  return { make, made, sent: (n = 0) => fs.readFileSync(logs[n], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>) };
}

function rig(fixtures: string[], over: Partial<AgyAccountDeps> = {}) {
  const s = spawner(fixtures);
  let state: ReturnType<AgyAccountDeps['observed']> = 'signed-out';
  const accountChanged = vi.fn(); const logs: unknown[] = [];
  const account = new AgyAccount({
    open: async () => s.make(), observed: () => state, observe: (next) => { state = next; }, busy: () => false, accountChanged, locked: () => false,
    log: (...a) => logs.push(a), ...over,
  });
  return { ...s, account, accountChanged, logs };
}
const methods = (lines: Array<Record<string, any>>) => lines.map((l) => l.method).filter(Boolean);

describe('signing in', () => {
  it('asks agy for its Google browser sign-in, says it is open, and ends signed in with the process closed', async () => {
    const r = rig([signInOk()]);
    expect(await r.account.signIn()).toBe(true);
    await vi.waitFor(async () => expect(await r.account.status()).toEqual({ state: 'signed-in' }));
    expect(r.sent().find((m) => m.method === 'authenticate')!.params).toEqual({ methodId: 'oauth-personal' });
    await vi.waitFor(() => expect(r.made[0].running).toBe(false));
  });

  it('two chats pressing at once share one agy and one browser page', async () => {
    const r = rig([signInWaits()]);
    await Promise.all([r.account.signIn(), r.account.signIn()]);
    await r.account.signIn();
    expect(r.made).toHaveLength(1);
    expect(await r.account.status()).toEqual({ state: 'signed-out', signingIn: true });
  });

  it('cancel ends the process, leaves no failure behind, and the next press starts a new sign-in', async () => {
    const r = rig([signInWaits(), signInOk()]);
    await r.account.signIn();
    expect(await r.account.cancelSignIn()).toBe(true);
    expect(r.made[0].running).toBe(false);
    expect(await r.account.status()).toEqual({ state: 'signed-out' });
    await r.account.signIn();
    await vi.waitFor(async () => expect((await r.account.status()).state).toBe('signed-in'));
  });

  it('a cancel while agy is still being found opens no browser', async () => {
    let found!: () => void;
    const gate = new Promise<void>((resolve) => { found = resolve; });
    const s = spawner([signInOk()]);
    const r = rig([], { open: async () => { await gate; return s.make(); } });
    const pressed = r.account.signIn();
    await r.account.cancelSignIn();
    found();
    expect(await pressed).toBe(true);
    expect(methods(s.sent())).toEqual([]);
    expect(await r.account.status()).toEqual({ state: 'signed-out' });
  });

  it('gives up at the limit, closes agy and says only that', async () => {
    const r = rig([signInWaits()], { timeoutMs: 1 });
    await r.account.signIn();
    await vi.waitFor(async () => expect(await r.account.status()).toEqual({ state: 'signed-out', signInFailed: 'The sign-in timed out.' }));
    await vi.waitFor(() => expect(r.made[0].running).toBe(false));
  });

  it('agy stopping on its own is a failure that can be tried again', async () => {
    const r = rig([signInWaits(), signInOk()]);
    await r.account.signIn();
    process.kill((r.made[0] as unknown as { child: { pid: number } }).child.pid);
    await vi.waitFor(async () => expect((await r.account.status()).signInFailed).toBe('Antigravity ended the sign-in before it finished.'));
    await r.account.signIn();
    await vi.waitFor(async () => expect(await r.account.status()).toEqual({ state: 'signed-in' }));
  });

  it('not installed is its own sentence, thrown to the button', async () => {
    const r = rig([], { open: async () => { throw new Error('ENOENT'); } });
    await expect(r.account.signIn()).rejects.toThrow("Antigravity isn't installed on this computer, or can't be run.");
    expect((await r.account.status()).signingIn).toBeUndefined();
  });
});

describe('a test copy of the app', () => {
  it('is any unpackaged or dev-profile copy; only the explicit switch opens it', () => {
    expect(agyAccountLocked(true, {})).toBe(false); // the installed app
    expect(agyAccountLocked(false, {})).toBe(true);
    expect(agyAccountLocked(true, { YOUCODED_PROFILE: 'dev' })).toBe(true);
    expect(agyAccountLocked(false, { YOUCODED_ALLOW_AGY_ACCOUNT: '0' })).toBe(true);
    expect(agyAccountLocked(false, { YOUCODED_PROFILE: 'dev', YOUCODED_ALLOW_AGY_ACCOUNT: '1' })).toBe(false);
  });
  it('refuses to sign in or out, says why, and never starts agy for it', async () => {
    const r = rig([signInOk()], { locked: () => true });
    await expect(r.account.signIn()).rejects.toThrow(/test copy of YouCoded/);
    await expect(r.account.signOut()).rejects.toThrow(/test copy of YouCoded/);
    expect(r.made).toHaveLength(0);
    expect(await r.account.status()).toEqual({ state: 'signed-out', testCopy: true });
  });
  it('the app itself decides it from how it was started', () => {
    const main = fs.readFileSync(fileURLToPath(new URL('../src/main/main.ts', import.meta.url)), 'utf8');
    expect(main).toContain('agyAccountLocked: agyAccountLocked(app.isPackaged, process.env)');
  });
  it('a manager nobody told otherwise is locked', async () => {
    const m = new AgyManager({ resolveCommand: () => process.execPath });
    managers.push(m);
    await expect(m.account.signOut()).rejects.toThrow(/test copy of YouCoded/);
  });
});

describe('what a failed sign-in says', () => {
  it('an agy that never answered is not called a sign-in that ended', () => {
    expect(accountFailureSentence(new AgyProcessError('agy did not answer initialize in 60 s', 'timed-out'))).toBe("Antigravity didn't answer.");
  });
  it.each(['Visit accounts.google.com/o/oauth2?x=1', 'go to 127.0.0.1:4123', 'localhost:99 is waiting', 'bad code=4/0Ab', 'token=abc'])('never shows a link without a scheme, or a code: %s', (said) => {
    expect(accountFailureSentence(new AcpRpcError(-32603, said))).toBe('Antigravity ended the sign-in before it finished.');
  });
  const recorded = (name: string) => {
    const lines = fs.readFileSync(path.join(REAL, name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const error = lines.map((l) => l.msg?.error).filter((e) => e && e.code !== -32000).at(-1);
    return new AcpRpcError(error.code, error.message);
  };
  it("agy's real no-browser answer loses its terminal instruction", () => {
    expect(recorded('signin-no-browser.jsonl').message).toMatch(/terminal/); // what must not reach the screen
    expect(accountFailureSentence(recorded('signin-no-browser.jsonl'))).toBe("Antigravity couldn't open a browser on this computer.");
  });
  it("agy's real cancelled answer", () => {
    expect(accountFailureSentence(recorded('signin-cancel.jsonl'))).toBe('The sign-in was cancelled.');
  });
  // Observed 2026-12-16 on agy 1.5.32: this answer came 300 s after an unanswered page opened.
  it('a page nobody answered is said as a timeout', () => {
    expect(accountFailureSentence(new AcpRpcError(-32603, 'Sign-in timed out. Try again.'))).toBe('The sign-in timed out.');
  });
  it('passes on other words, but never a link or a command', () => {
    expect(accountFailureSentence(new AcpRpcError(-32603, 'Access denied'))).toBe('Antigravity ended the sign-in before it finished. It said: Access denied');
    expect(accountFailureSentence(new AcpRpcError(-32603, 'open https://accounts.example/x?code=1'))).toBe('Antigravity ended the sign-in before it finished.');
    expect(accountFailureSentence(new AcpRpcError(-32603, 'Run `agy`'))).toBe('Antigravity ended the sign-in before it finished.');
  });
});

describe('is it signed in?', () => {
  it('asks agy without creating a conversation, so a sign-in or sign-out done outside the app is noticed', async () => {
    const r = rig([listOk(), listSignedOut()]);
    expect(await r.account.status(true)).toEqual({ state: 'signed-in' });
    expect(await r.account.status(true)).toEqual({ state: 'signed-out' });
    expect(methods(r.sent(0))).toEqual(['initialize', 'session/list']);
    expect(r.made.every((c) => !c.running)).toBe(true);
  });
  it('any other failure leaves what was known', async () => {
    const r = rig([script(out('initialize', 1), res(1), out('session/list', 2), fail(2, -32603, 'boom'))]);
    expect(await r.account.status(true)).toEqual({ state: 'signed-out' });
  });
  it('does not start a second agy while a chat starts or a sign-in is open', async () => {
    const busy = rig([listOk()], { busy: () => true });
    await busy.account.status(true);
    expect(busy.made).toHaveLength(0);
    const open = rig([signInWaits()]);
    await open.account.signIn();
    await open.account.status(true);
    expect(open.made).toHaveLength(1);
  });
});

describe('signing out', () => {
  it("uses agy's own logout and tells the open chats", async () => {
    const r = rig([script(out('initialize', 1), res(1, CAN_LOGOUT), out('logout', 2), res(2))]);
    expect(await r.account.signOut()).toBe(true);
    expect(methods(r.sent())).toEqual(['initialize', 'logout']);
    expect(r.accountChanged).toHaveBeenCalledOnce();
    expect(await r.account.status()).toEqual({ state: 'signed-out' });
  });
  it('an agy that does not offer logout is never asked', async () => {
    const r = rig([script(out('initialize', 1), res(1))]);
    await expect(r.account.signOut()).rejects.toThrow(/doesn't let YouCoded sign it out/);
    expect(methods(r.sent())).toEqual(['initialize']);
    expect(r.accountChanged).not.toHaveBeenCalled();
  });
  it('a failure is said and changes nothing', async () => {
    const r = rig([script(out('initialize', 1), res(1, CAN_LOGOUT), out('logout', 2), fail(2, -32603, 'keyring locked'))]);
    await expect(r.account.signOut()).rejects.toThrow("Antigravity couldn't sign out. It said: keyring locked");
    expect(await r.account.status()).toEqual({ state: 'signed-out' }); // the rig's own starting observation, untouched
  });
  it('agy stopping after it was told to sign out leaves the result unknown: said so, and open chats reconnect', async () => {
    const r = rig([script(out('initialize', 1), res(1, CAN_LOGOUT), out('logout', 2))]);
    const asked = r.account.signOut();
    const failed = expect(asked).rejects.toThrow("Antigravity didn't confirm that it signed out.");
    await vi.waitFor(() => expect(methods(r.sent())).toContain('logout'));
    process.kill((r.made[0] as unknown as { child: { pid: number } }).child.pid);
    await failed;
    expect(await r.account.status()).toEqual({ state: 'unknown' });
    expect(r.accountChanged).toHaveBeenCalledOnce();
  });
  it('real agy 1.5.32 does offer it', () => {
    const line = fs.readFileSync(path.join(REAL, 'signin-cancel.jsonl'), 'utf8').split('\n').map((l) => l && JSON.parse(l)).find((l) => l?.msg?.id === 1 && l.dir === 'in');
    expect(line.msg.result.agentCapabilities.auth.logout).toBeTruthy();
  });
});

describe('a chat that loses its sign-in', () => {
  const manager = (fixtures: string[]) => {
    const s = spawner(fixtures); const events: TranscriptEvent[] = [];
    const m = new AgyManager({ accountLocked: false, publish: { transcript: (_id, e) => events.push(e), hook: () => {}, side: () => {} }, resolveCommand: () => process.execPath, hostOptions: () => ({ clientFactory: (o) => s.make(o) }) });
    managers.push(m);
    return { ...s, m, events, cards: () => events.filter((e) => e.type === 'session-error' && (e.data as any).errorCode === 'antigravity-signin-required') };
  };
  const started = (...rest: Step[]) => script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), ...rest);
  // The -32000 answer to session/prompt is the ACP spec's; only session/new, list and resume were seen giving it for real.
  const refused = () => started(out('session/prompt', 3), fail(3, -32000, 'Authentication required'));
  const resumed = () => script(out('initialize', 1), res(1), out('session/resume', 2), res(2, {}), out('session/prompt', 3), chunk('hi'), res(3, { stopReason: 'end_turn' }));

  it('offers the sign-in, keeps the message unsent, and after the sign-in the same conversation goes on in a new process', async () => {
    const r = manager([refused(), signInOk(), resumed()]);
    await r.m.create('yc-1', { cwd: tmp });
    expect(await r.m.send('yc-1', 'hello')).toMatchObject({ status: 'not-sent' });
    expect(r.cards()).toHaveLength(1);
    expect((await r.m.account.status()).state).toBe('signed-out');
    await r.m.account.signIn();
    await vi.waitFor(async () => expect((await r.m.account.status()).state).toBe('signed-in'));
    expect(await r.m.send('yc-1', 'hello')).toEqual({ status: 'delivered', steered: false });
    expect(r.sent(2).find((m) => m.method === 'session/resume')!.params).toMatchObject({ sessionId: 'S' });
    expect(r.made[0].running).toBe(false);
  });

  it('still signed out on the next message: the card again, nothing sent', async () => {
    const r = manager([refused(), script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32000, 'Authentication required'))]);
    await r.m.create('yc-1', { cwd: tmp });
    await r.m.send('yc-1', 'hello');
    expect(await r.m.send('yc-1', 'hello')).toMatchObject({ status: 'not-sent' });
    expect(r.cards()).toHaveLength(2);
  });

  it('after a sign-in every other open chat reconnects too, so it is not asked again', async () => {
    const r = manager([refused(), started(out('session/prompt', 3), fail(3, -32000, 'Authentication required')), signInOk(), resumed()]);
    await r.m.create('a', { cwd: tmp });
    await r.m.create('b', { cwd: tmp });
    await r.m.send('a', 'hello');
    await r.m.account.signIn();
    await vi.waitFor(async () => expect((await r.m.account.status()).state).toBe('signed-in'));
    expect(await r.m.send('b', 'hello')).toEqual({ status: 'delivered', steered: false });
    expect(r.cards()).toHaveLength(1);
    expect((await r.m.account.status()).state).toBe('signed-in');
  });

  it('a late refusal from a process started before the sign-in does not mark the computer signed out again', async () => {
    const s = started(out('session/prompt', 3), out('session/prompt', 4), fail(3, -32000, 'Authentication required'));
    const r = manager([s, signInOk()]);
    await r.m.create('a', { cwd: tmp });
    const first = r.m.send('a', 'one'); // in flight on the old process
    await vi.waitFor(() => expect(methods(r.sent(0))).toContain('session/prompt'));
    await r.m.account.signIn();
    await vi.waitFor(async () => expect((await r.m.account.status()).state).toBe('signed-in'));
    void r.m.send('a', 'two'); // lets the script go on to the refusal
    expect(await first).toMatchObject({ status: 'not-sent' });
    expect((await r.m.account.status()).state).toBe('signed-in');
  });

  it("a -32000 that is not the recorded signed-out answer shows agy's own words and asks for no sign-in", async () => {
    const r = manager([started(out('session/prompt', 3), fail(3, -32000, 'Account quota is unavailable.'))]);
    await r.m.create('yc-1', { cwd: tmp });
    await r.m.send('yc-1', 'hello');
    expect(r.cards()).toHaveLength(0);
    expect(r.events.find((e) => e.type === 'session-error')!.data).toMatchObject({ text: expect.stringContaining('Account quota is unavailable.') });
    expect((await r.m.account.status()).state).toBe('signed-in');
  });

  it("the same when a chat starts or is reopened: agy's words, and the conversation is not replaced", async () => {
    const ineligible = script(out('initialize', 1), res(1), out('session/new', 2), fail(2, -32000, 'This account is not eligible for Antigravity.'));
    await expect(manager([ineligible]).m.create('x', { cwd: tmp })).rejects.toMatchObject({ code: 'start-failed', message: expect.stringContaining('not eligible') });
    const r = manager([refused(), script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32000, 'This account is not eligible for Antigravity.'))]);
    await r.m.create('yc-1', { cwd: tmp });
    await r.m.send('yc-1', 'hello');
    expect(await r.m.send('yc-1', 'hello')).toMatchObject({ status: 'not-sent' });
    expect(methods(r.sent(1))).toEqual(['initialize', 'session/resume']);
    expect(r.cards()).toHaveLength(1); // the first, real signed-out answer only
    expect(r.events.filter((e) => e.type === 'session-error').at(-1)!.data).toMatchObject({ text: expect.stringContaining('not eligible') });
  });

  it('signing out reaches an open chat: its next message goes through a new process', async () => {
    const r = manager([started(), script(out('initialize', 1), res(1, CAN_LOGOUT), out('logout', 2), res(2)), script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32000, 'Authentication required'))]);
    await r.m.create('yc-1', { cwd: tmp });
    await r.m.account.signOut();
    expect(await r.m.send('yc-1', 'hello')).toMatchObject({ status: 'not-sent' });
    expect(methods(r.sent(0))).not.toContain('session/prompt');
    expect(r.cards()).toHaveLength(1);
  });

  it('a sign-in survives the chat it was started from being closed', async () => {
    const r = manager([refused(), signInWaits()]);
    await r.m.create('yc-1', { cwd: tmp });
    await r.m.send('yc-1', 'hello');
    await r.m.account.signIn();
    await r.m.destroy('yc-1');
    expect((await r.m.account.status()).signingIn).toBe(true);
    expect(r.made[1].running).toBe(true);
    await r.m.destroyAll(); // app quit ends it
    expect(r.made[1].running).toBe(false);
  });
});

describe('the browser agy opens', () => {
  it('agy keeps the variables xdg-open picks the browser from (without KDE_SESSION_VERSION Plasma opened nothing)', () => {
    const desktop = { KDE_SESSION_VERSION: '6', KDE_FULL_SESSION: 'true', XAUTHORITY: '/run/x', DESKTOP_SESSION: 'plasma', XDG_CURRENT_DESKTOP: 'KDE' };
    expect(buildAgyEnv({ ...desktop, SECRET_TOKEN: 'x' })).toEqual(desktop);
  });
});
