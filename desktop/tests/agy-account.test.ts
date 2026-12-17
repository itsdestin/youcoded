import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient, buildAgyEnv } from '../src/main/agy/acp-client';
import { AcpRpcError, AgyProcessError } from '../src/main/agy/acp-types';
import { AgyAccount, accountFailureSentence, agyAccountLocked, type AgyAccountDeps } from '../src/main/agy/account';
import { AgyManager } from '../src/main/agy/manager';
import { AgyModelCache } from '../src/main/agy/model-cache';
import type { AgyReport } from '../src/main/agy/report-channel';
import { AgyUsageReader } from '../src/main/agy/usage';
import { findChannel } from '../src/main/ipc/channel-table';
import type { TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';
import { recordedLines } from './helpers/agy-chat';
import { agyRigs, configOptions, err, modelsWhenKnown, opened, say, update, type AgyRig } from './helpers/agy-manager-rig';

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
    // WHY the whole answer: the chat's own start already made the state "signed in", so only `signingIn` going away says this one has finished.
    await vi.waitFor(async () => expect(await r.m.account.status()).toEqual({ state: 'signed-in' }));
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
    expect(buildAgyEnv({ ...desktop, GEMINI_API_KEY: 'x', YOUCODED_PROFILE: 'dev' })).toEqual(desktop);
  });
});

describe('a sign-in beside everything else a chat can be doing', () => {
  const { tmp: home, rig: chats } = agyRigs();
  const UNLOCKED = { accountLocked: false };
  const reopened = (...rest: Step[]): Step[] => [out('initialize', 1), res(1), out('session/resume', 2), res(2, {}), ...rest];
  const signIn: Step[] = [out('initialize', 1), res(1), out('authenticate', 2), res(2)];
  const signOut: Step[] = [out('initialize', 1), res(1, CAN_LOGOUT), out('logout', 2), res(2)];
  const answered = (id: number, text: string): Step[] => [out('session/prompt', id), say('S', text), res(id, { stopReason: 'end_turn' })];
  const signedOut = (method: string, id: number): Step[] => [out(method, id), err(id, -32000, 'Authentication required')];
  const turns = (r: AgyRig, n: number) => vi.waitFor(() => expect(r.types().filter((t) => t === 'turn-complete')).toHaveLength(n));
  const signInNow = async (r: AgyRig) => { await r.manager.account.signIn(); await vi.waitFor(async () => expect(await r.manager.account.status()).toEqual({ state: 'signed-in' })); };
  const cards = (r: AgyRig) => r.events.filter((e) => e.type === 'session-error' && (e.data as any).errorCode === 'antigravity-signin-required');
  const asked = (r: AgyRig, n: number) => methods(r.sent(n));
  const offering = (id: string) => ({ configOptions: configOptions(id, id) });

  it('the limits, the model list and the open chat all follow: signed out, then in to another account', async () => {
    const usageAnswer = fs.readFileSync(path.join(REAL, 'usage.json'), 'utf8');
    let clock = 1_000_000; const waiting: Array<() => void> = [];
    const run = vi.fn(async () => ({ code: 0, stdout: usageAnswer, stderr: '' }));
    const usage = new AgyUsageReader({ findAgy: async () => '/bin/agy', run, now: () => clock, later: (fn) => { waiting.push(fn); return () => undefined; } });
    const modelCache = new AgyModelCache(path.join(home, 'models.json'));
    const r = chats([opened('S', offering('first')), signOut, signIn, [...opened('P', offering('second')), out('session/close', 3), res(3)], reopened(...answered(3, 'hi'))], { ...UNLOCKED, usage, modelCache, now: () => Date.parse('2026-12-16T22:00:00Z') });
    const families = async () => (await r.manager.modelsNow()).data?.families.map((f) => f.id);
    await r.manager.create('c', { cwd: home });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    await vi.waitFor(async () => expect((await modelCache.read())?.families.map((f) => f.id)).toEqual(['first']));
    expect(await families()).toEqual(['first']);

    await r.manager.account.signOut();
    expect(r.manager.usageForStatus()).toBeNull();
    expect(r.manager.status().state).toBe('signed-out');

    await signInNow(r);
    clock += 60_000; for (const fn of waiting.splice(0)) fn(); // the one read a minute
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull()); // without waiting for a message
    expect(run).toHaveBeenCalledTimes(2);
    await families(); // the first look starts the one question to agy and is not held up by it
    await vi.waitFor(async () => expect(await families()).toEqual(['second']));
    expect(r.clients).toHaveLength(4);
    expect(await r.manager.send('c', 'hello')).toMatchObject({ status: 'delivered' });
    await turns(r, 1);
    expect(asked(r, 0)).not.toContain('session/prompt');
    expect(r.sent(4).find((m) => m.method === 'session/resume')!.params).toMatchObject({ sessionId: 'S' });
  });

  it('signing in to another account without signing out first drops the old limits at once', async () => {
    const usageAnswer = fs.readFileSync(path.join(REAL, 'usage.json'), 'utf8'); const waiting: Array<() => void> = [];
    const usage = new AgyUsageReader({ findAgy: async () => '/bin/agy', run: async () => ({ code: 0, stdout: usageAnswer, stderr: '' }), now: () => 1_000_000, later: (fn) => { waiting.push(fn); return () => undefined; } });
    const r = chats([opened('S'), signIn], { ...UNLOCKED, usage, now: () => Date.parse('2026-12-16T22:00:00Z') });
    await r.manager.create('c', { cwd: home });
    await vi.waitFor(() => expect(r.manager.usageForStatus()).not.toBeNull());
    await signInNow(r);
    expect(r.manager.usageForStatus()).toBeNull();
    expect(waiting).toHaveLength(1); // the new account's are already asked for
  });

  it('a message added to a turn that is still running joins it, on the agy it started in', async () => {
    const r = chats([[...opened('S'), out('session/prompt', 3), say('S', 'working'), out('session/prompt', 4), res(4, { stopReason: 'end_turn' }), res(3, { stopReason: 'end_turn' })], signIn], UNLOCKED);
    await r.manager.create('c', { cwd: home });
    await r.manager.send('c', 'hello');
    await signInNow(r);
    expect(await r.manager.send('c', 'also this')).toEqual({ status: 'delivered', steered: true });
    await turns(r, 1);
    expect(r.clients).toHaveLength(2);
  });

  it('a model list asked for before a sign-out neither says "signed in" afterwards nor is kept', async () => {
    const modelCache = new AgyModelCache(path.join(home, 'late.json'));
    const r = chats([[out('initialize', 1), res(1), out('session/new', 2), out('session/cancel'), res(2, { sessionId: 'P', ...offering('old') })], signOut], { ...UNLOCKED, modelCache });
    const asking = modelsWhenKnown(r.manager);
    await vi.waitFor(() => expect(asked(r, 0)).toContain('session/new'));
    await r.manager.account.signOut();
    r.clients[0].cancel('P'); // only lets the fake agy give its late answer
    expect(await asking).toBeNull();
    expect(r.manager.status().state).toBe('signed-out');
    expect(await modelCache.read()).toBeNull();
  });

  it('a model picked after the sign-in changed waits for the new process: the old one may not have it', async () => {
    const r = chats([opened('S'), signIn, reopened(out('session/set_model', 3), res(3), ...answered(4, 'hi'))], UNLOCKED);
    await r.manager.create('c', { cwd: home });
    await signInNow(r);
    expect(await r.manager.setModel('c', 'second')).toEqual({ status: 'switched' });
    await r.manager.send('c', 'hello');
    expect(asked(r, 0)).not.toContain('session/set_config_option');
    expect(r.sent(2).find((m) => m.method === 'session/set_config_option')!.params).toMatchObject({ configId: 'model', value: 'second' });
  });

  it('the send answers "signed out", so the box keeps the message and no other sentence hides why; another refusal stays a refusal', async () => {
    const send = (r: AgyRig) => findChannel('native:send')!.handler({ sessionId: 'c', text: 'look', attachments: [path.join(home, 'notes.txt')] }, { runtime: { agy: r.manager } } as never);
    fs.writeFileSync(path.join(home, 'notes.txt'), 'x');
    const refusedRestart = [out('initialize', 1), res(1), ...signedOut('session/resume', 2)] as Step[];
    const r = chats([[...opened('S'), ...signedOut('session/prompt', 3)], refusedRestart, [out('initialize', 1), res(1), out('session/resume', 2), err(2, -32000, 'This account is not eligible for Antigravity.')]], UNLOCKED);
    await r.manager.create('c', { cwd: home });
    expect(await send(r)).toEqual({ status: 'failed', reason: 'signed-out' });
    expect(await send(r)).toEqual({ status: 'failed', reason: 'signed-out' }); // refused while reopening, before anything was sent
    expect(cards(r)).toHaveLength(2);
    expect(r.sides.filter((s) => s.kind === 'message-undelivered')).toHaveLength(1);
    expect(await send(r)).toEqual({ status: 'failed', reason: 'refused' });
    expect(cards(r)).toHaveLength(2);
  });

  it('a Compact and a Clear that are refused offer the sign-in too, and the next one runs in a new process', async () => {
    const r = chats([[...opened('S'), ...answered(3, 'hi'), ...signedOut('session/prompt', 4)], [out('initialize', 1), res(1), ...signedOut('session/resume', 2)],
      [out('initialize', 1), res(1), ...signedOut('session/new', 2)], signIn, reopened(out('session/prompt', 3), res(3, { stopReason: 'end_turn' }))], UNLOCKED);
    await r.manager.create('c', { cwd: home });
    await r.manager.send('c', 'hello'); await turns(r, 1);
    expect(await r.manager.compact('c')).toMatchObject({ ok: false, reason: 'error' });
    expect(cards(r)).toHaveLength(1);
    expect(r.manager.status().state).toBe('signed-out');
    expect(await r.manager.compact('c')).toMatchObject({ ok: false }); // refused while reopening
    expect(cards(r)).toHaveLength(2);
    expect(await r.manager.clear('c')).toMatchObject({ ok: false });
    expect(cards(r)).toHaveLength(3);
    await signInNow(r);
    expect(await r.manager.compact('c')).toEqual({ ok: true });
    expect(asked(r, 4)).toEqual(['initialize', 'session/resume', 'session/prompt']);
    expect(r.events.map((e) => e.type)).not.toContain('context-clear');
  });

  it('a sign-in during a Compact lets it finish; a refusal of it then is about the old sign-in only', async () => {
    for (const [end, ok] of [[res(4, { stopReason: 'end_turn' }), true], [err(4, -32000, 'Authentication required'), false]] as const) {
      const r = chats([[...opened('S'), ...answered(3, 'hi'), out('session/prompt', 4), out('session/cancel'), end], signIn, reopened(...answered(3, 'again'))], UNLOCKED);
      await r.manager.create('c', { cwd: home });
      await r.manager.send('c', 'hello'); await turns(r, 1);
      const compacting = r.manager.compact('c');
      await vi.waitFor(() => expect(asked(r, 0).filter((m) => m === 'session/prompt')).toHaveLength(2));
      await signInNow(r);
      expect(r.clients[0].running).toBe(true);
      r.clients[0].cancel('S'); // only lets the fake agy end the Compact now
      expect((await compacting).ok).toBe(ok);
      expect(r.manager.status().state).toBe('ready');
      expect(await r.manager.send('c', 'go on')).toMatchObject({ status: 'delivered' });
      expect(asked(r, 2)).toContain('session/resume');
    }
  });

  const permission: Step = { dir: 'in', msg: { jsonrpc: '2.0', id: 'ask', method: 'session/request_permission', params: {
    sessionId: 'S', toolCall: { toolCallId: 'cmd', kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'ls' } }, options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' }] } } };
  const question: Step = { dir: 'in', msg: { jsonrpc: '2.0', id: 'ask', method: 'elicitation/create', params: { ...recordedLines('ask-accept').find((l) => l.msg.method === 'elicitation/create')!.msg.params as object, sessionId: 'S', toolCallId: 'q' } } };
  const reply: Step = { dir: 'out', msg: { jsonrpc: '2.0', id: 'ask', result: {} } };
  it.each([['an approval', permission], ['a question', question]] as const)('%s open while the person signs in stays open and still answers the agy that asked', async (_what, ask) => {
    const hooks: Array<{ type: string; payload: Record<string, any> }> = [];
    const r = chats([[...opened('S'), out('session/prompt', 3), ask, reply, say('S', 'done'), res(3, { stopReason: 'end_turn' })], signIn, reopened(...answered(3, 'again'))], UNLOCKED, { hook: (e) => hooks.push(e as never) });
    await r.manager.create('c', { cwd: home });
    await r.manager.send('c', 'hello');
    await vi.waitFor(() => expect(hooks).toHaveLength(1));
    await signInNow(r);
    expect(hooks).toHaveLength(1);
    expect(r.manager.respondPermission(hooks[0].payload._requestId, { decision: { behavior: 'deny' } })).toBe(true);
    await turns(r, 1);
    expect(r.sent(0).some((m) => m.id === 'ask')).toBe(true);
    await r.manager.send('c', 'next'); await turns(r, 2);
    expect(asked(r, 2)).toContain('session/resume');
  });

  it('a sub-agent still at work when the turn ended keeps working through the sign-in, and is ended honestly by the message that replaces its agy', async () => {
    const child = 'd70784cc-0000-4000-8000-000000000001';
    const launch = ['in_progress', 'completed'].map((status) => update('S', { sessionUpdate: 'tool_call', toolCallId: 'launch', status, kind: 'other', name: 'invoke_subagent', rawInput: { Prompt: 'p', Role: 'Reader', TypeName: 'research' } }));
    const lines: Array<(r: AgyReport) => void> = [];
    const plugin = { beforeChat: async () => undefined, accept: vi.fn(), notice: async () => ({ needed: false, plugin: true }), status: vi.fn(), install: vi.fn(), remove: vi.fn() };
    const r = chats([[...opened('S'), out('session/prompt', 3), ...launch, out('session/cancel'), res(3, { stopReason: 'end_turn' })], signIn, reopened(...answered(3, 'again'))],
      { ...UNLOCKED, reporter: { plugin, channel: { open: async (hear) => { lines.push(hear); return { env: {}, close: () => undefined }; } } } });
    const statuses = () => r.events.flatMap((e) => (e.type === 'background-task' ? [(e.data as any).backgroundTask.status] : []));
    await r.manager.create('c', { cwd: home });
    await r.manager.send('c', 'go');
    await vi.waitFor(() => expect(r.types()).toContain('tool-result'));
    lines[0]({ event: 'PostToolUse', root: 'S', conversation: 'S', call: { id: 'launch', name: 'invoke_subagent', args: {} }, result: `"conversationId": "${child}"` });
    await signInNow(r);
    expect(statuses()).toEqual([]);
    expect(r.clients[0].running).toBe(true);
    r.clients[0].cancel('S'); // only lets the fake agy end the turn now
    await turns(r, 1);
    await r.manager.send('c', 'next'); await turns(r, 2);
    expect(statuses()).toHaveLength(1); // ended once, however it ended
    expect(lines).toHaveLength(2); // the new process reports on its own line
    const before = r.events.length;
    lines[0]({ event: 'PostToolUse', root: 'S', conversation: child, call: { id: 's', name: 'read_file', args: {} }, result: 'x' });
    expect(r.events).toHaveLength(before);
  });
});

describe('what the app last knew, kept between runs', () => {
  const file = () => path.join(tmp, `last-${counter++}.json`);
  const run = (lastState: string, fixture: string) => {
    const s = spawner([fixture]);
    const manager = new AgyManager({ resolveCommand: () => process.execPath, hostOptions: () => ({ clientFactory: (o) => s.make(o) }), lastStateFile: lastState });
    managers.push(manager);
    return { ...s, manager };
  };
  const saved = (f: string, state: string) => vi.waitFor(() => expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ state }));

  it('a computer signed in last time counts as signed in at the next start, without waiting for agy', async () => {
    const f = file();
    await run(f, listOk()).manager.account.status(true);
    await saved(f, 'ready');
    const next = run(f, listOk());
    expect(await next.manager.signedInLastTime()).toBe(true);
    expect(next.made).toHaveLength(0); // the answer came from the file
  });

  // WHY (task 20 re-review, New 1): nothing asks Antigravity at launch, so a screen reading the status first got "unknown" and hid Antigravity
  // from someone who uses it. The status now also says what was true last time, read from our own file; it still starts nothing.
  it('the status says it was signed in last time while nothing has been seen this run, and starts nothing to say so', async () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ state: 'ready' }));
    const r = run(f, listOk());
    expect(await r.manager.account.status()).toMatchObject({ state: 'unknown', signedInLastTime: true });
    expect(r.made).toHaveLength(0);
    fs.writeFileSync(f, JSON.stringify({ state: 'signed-out' }));
    expect(await run(f, listOk()).manager.account.status()).not.toHaveProperty('signedInLastTime');
  });

  it('reading it starts nothing, then or later: someone who does not use Antigravity never has it run behind their back', async () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ state: 'ready' }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const r = run(f, listSignedOut());
      expect(await r.manager.signedInLastTime()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(r.made).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('a sign-out seen by a screen that shows Antigravity is known at the next start', async () => {
    const f = file();
    fs.writeFileSync(f, JSON.stringify({ state: 'ready' }));
    await run(f, listSignedOut()).manager.account.status(true);
    await saved(f, 'signed-out');
    expect(await run(f, listOk()).manager.signedInLastTime()).toBe(false);
  });

  it('writes nothing on a computer without Antigravity, and only corrects an answer that is already there', async () => {
    const f = file();
    const missing = () => { const m = new AgyManager({ resolveCommand: () => 'agy', lastStateFile: f }); managers.push(m); return m; };
    const first = missing();
    expect(await first.account.status(true)).toMatchObject({ state: 'not-installed' });
    await (first as any).lastState.writes;
    expect(fs.existsSync(f)).toBe(false);
    fs.writeFileSync(f, JSON.stringify({ state: 'ready' })); // it was here, and has been removed since
    await missing().account.status(true);
    await saved(f, 'not-installed');
  });

  it.each(['', '{"state":"unknown"}', 'null', '{torn'])('nothing usable on disk (%s) is "not known", never "signed in"', async (content) => {
    const f = file();
    if (content) fs.writeFileSync(f, content);
    expect(await run(f, listOk()).manager.signedInLastTime()).toBe(false);
  });
});

describe('waiting for the sign-in to end (the welcome screen)', () => {
  it('says how it ended: signed in, cancelled, or the reason', async () => {
    const ok = rig([signInOk()]);
    await ok.account.signIn();
    expect(await ok.account.waitForSignIn()).toBe('signed-in');
    const left = rig([signInWaits()]);
    await left.account.signIn();
    const ended = left.account.waitForSignIn();
    await left.account.cancelSignIn();
    expect(await ended).toBe('cancelled');
    const refused = rig([script(out('initialize', 1), res(1), out('authenticate', 2), fail(2, -32000, 'no browser is available'))]);
    await refused.account.signIn();
    expect(await refused.account.waitForSignIn()).toEqual({ error: "Antigravity couldn't open a browser on this computer." });
  });
});
