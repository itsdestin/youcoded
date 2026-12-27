import fs from 'node:fs';
import { agyRigs, configOptions, modelsWhenKnown, opened, type Step as RigStep } from './helpers/agy-manager-rig';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyManager, shouldTearDownAfterFailedStart, type AgyManagerDeps, type AgyPublishers } from '../src/main/agy/manager';
import { AgyModelCache } from '../src/main/agy/model-cache';
import { agyRuleScope } from '../src/main/agy/grants';
import { AgyPermissions } from '../src/main/agy/permissions';
import { AgyStore } from '../src/main/agy/store';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY, fixturePath } from './helpers/agy-acp-harness';

// AgyManager over the fake agy (recorded real traffic, or tiny hand-built scripts). The `agy` program is "found" by an injected
// resolver that answers node itself, and each chat's fake is chosen through hostOptions. Every wait is on an event or vi.waitFor.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-mgr-'));
let counter = 0;
const managers: AgyManager[] = [];
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.destroyAll())); });
// WHY retries: a late write from a just-killed child can raise ENOTEMPTY into a passing test (test-suite-hygiene).
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

type Step = { dir: 'in' | 'out'; msg: Record<string, unknown> };
const out = (method: string, id?: number): Step => ({ dir: 'out', msg: { jsonrpc: '2.0', method, ...(id !== undefined ? { id } : {}) } });
const res = (id: number, result: unknown = {}): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
function script(...steps: Step[]): string {
  const file = path.join(tmp, `script-${counter++}.jsonl`);
  fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  return file;
}
/** A script in which agy asks permission for ONE tool call, waits for the answer, then ends the turn. */
function askScript(toolInput: Record<string, unknown>, kind = 'execute', name = 'run_command'): string {
  return script(
    out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3),
    { dir: 'in', msg: { jsonrpc: '2.0', id: '1', method: 'session/request_permission', params: { sessionId: 'S',
      toolCall: { sessionUpdate: 'tool_call', toolCallId: 'c1', name, kind, title: 'a tool', rawInput: toolInput, args: toolInput },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: '1' } },
    res(3, { stopReason: 'end_turn' }),
  );
}

interface Rig {
  manager: AgyManager;
  events: TranscriptEvent[]; hooks: HookEvent[]; sides: Array<Parameters<AgyPublishers['side']>[1]>;
  clients: AgyAcpClient[];
  /** The lines the client of spawn `n` wrote (the fake's own log of what really crossed the pipe). */
  sent(n?: number): Array<Record<string, any>>;
}

/** `fixtures` is one script/recording per chat, in the order chats are created (the last one repeats). */
/** The id on the newest approval card: ours, random, not agy's number. */
const askId = (r: Rig): string => r.hooks.filter((h) => h.type === 'PermissionRequest').at(-1)!.payload._requestId as string;

function rig(fixtures: string[], over: Partial<AgyManagerDeps> = {}): Rig {
  const events: TranscriptEvent[] = []; const hooks: HookEvent[] = []; const sides: Array<Parameters<AgyPublishers['side']>[1]> = [];
  const clients: AgyAcpClient[] = []; const logs: string[] = [];
  const manager = new AgyManager({
    publish: { transcript: (_id, e) => events.push(e), hook: (h) => hooks.push(h), side: (_id, u) => sides.push(u) },
    resolveCommand: () => process.execPath,
    hostOptions: () => ({
      clientFactory: (options) => {
        const log = path.join(tmp, `sent-${counter++}.jsonl`);
        fs.writeFileSync(log, ''); logs.push(log);
        const fixture = fixtures[Math.min(clients.length, fixtures.length - 1)];
        const client = new AgyAcpClient({ ...options, binaryPath: process.execPath, args: [FAKE_AGY, fixture], env: { AGY_FAKE_LOG: log }, closeGraceMs: 5000 });
        clients.push(client);
        return client;
      },
    }),
    ...over,
  });
  managers.push(manager);
  return { manager, events, hooks, sides, clients, sent: (n = 0) => fs.readFileSync(logs[n], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}
const types = (r: Rig) => r.events.map((e) => e.type);
const pidOf = (client: AgyAcpClient): number => (client as unknown as { child: { pid: number } }).child.pid;
function pidGone(pid: number): boolean { try { process.kill(pid, 0); return false; } catch { return true; } }
const S1 = fixturePath('s1');
const MODEL = 'gemini-4-hydrogen-low';

describe('the first-use notice', () => {
  const plugin = (accepted: boolean) => {
    const p = {
      accepted, beforeChat: vi.fn(async () => undefined), status: vi.fn(), install: vi.fn(), remove: vi.fn(),
      accept: vi.fn(async () => { p.accepted = true; }), notice: async () => ({ needed: !p.accepted, plugin: true }),
    };
    return p;
  };
  const { rig: beside } = agyRigs();
  const channel = { open: async () => null } as unknown as NonNullable<AgyManagerDeps['reporter']>['channel'];

  it('until it is accepted no chat starts or reopens, no agy runs and nothing is installed; accepting counts for every later chat', async () => {
    const p = plugin(false);
    const beforeChat = vi.fn(async () => ({ ran: false as const, reason: 'timeout' as const }));
    const r = rig([S1], { reporter: { plugin: p, channel }, skills: { beforeChat, noteSkillsChanged: vi.fn() } });
    await expect(r.manager.create('yc-1', { cwd: tmp })).rejects.toMatchObject({ code: 'notice-required', detail: 'plugin' });
    await expect(r.manager.resume('yc-1')).rejects.toMatchObject({ code: 'notice-required' });
    expect([r.clients.length, p.beforeChat.mock.calls.length, beforeChat.mock.calls.length]).toEqual([0, 0, 0]);
    await r.manager.requireNotice(true);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.create('yc-2', { cwd: tmp });
    expect(p.accept).toHaveBeenCalledOnce();
  });

  // WHY it can happen: the acceptance is one small file, and a read error counts as "not accepted".
  it('never cuts off a chat that is open: Clear, a Compact that never ended, a new sign-in and a crash all go on; only another chat is refused', async () => {
    const timers: Array<() => void> = [];
    const p = plugin(true);
    const reopened = (...rest: RigStep[]): RigStep[] => [out('initialize', 1), res(1), out('session/resume', 2), res(2, {}), ...rest];
    const turn = [out('session/prompt', 3), res(3, { stopReason: 'end_turn' })];
    const r = beside([[...opened('OLD'), ...turn], [...opened('NEW'), ...turn, out('session/prompt', 4), out('session/cancel')], reopened(...turn), reopened(...turn), reopened(...turn)],
      { reporter: { plugin: p, channel } }, {}, { later: (fn) => { timers.push(fn); return () => undefined; } });
    const talk = async (n: number) => {
      expect(await r.manager.send('c', 'go on')).toMatchObject({ status: 'delivered' });
      await vi.waitFor(() => expect(r.types().filter((t) => t === 'turn-complete')).toHaveLength(n));
    };
    await r.manager.create('c', { cwd: tmp });
    await talk(1);
    p.accepted = false;
    expect(await r.manager.clear('c')).toEqual({ ok: true });
    await talk(2);
    const compacting = r.manager.compact('c');
    await vi.waitFor(() => expect(r.sent(1).filter((m) => m.method === 'session/prompt')).toHaveLength(2));
    timers[0]();
    await vi.waitFor(() => expect(timers).toHaveLength(2));
    timers[1]();
    expect(await compacting).toMatchObject({ ok: false });
    await talk(3);
    (r.manager as unknown as { accountChanged(): void }).accountChanged(); // what a new sign-in does to every open chat
    await talk(4);
    await r.clients[3].close();
    await talk(5);
    expect(r.clients).toHaveLength(5);
    await expect(r.manager.create('d', { cwd: tmp })).rejects.toMatchObject({ code: 'notice-required' });
    expect(r.clients).toHaveLength(5);
  });
});

describe('AgyManager lifecycle', () => {
  // Antigravity takes instructions only when a conversation is made, so a page chat's note goes in there.
  it('tells a new conversation about the page it was started for', async () => {
    const r = rig([S1]);
    await r.manager.create('yc-1', { cwd: tmp, instructions: 'This chat is the assistant for the page "Money".' });
    const made = r.sent(0).find((m) => m.method === 'session/new')!;
    expect(made.params._meta.antigravity.systemPrompt.append).toContain('assistant for the page "Money"');
    await r.manager.destroy('yc-1');
  });

  it('creates a chat, sends, streams transcript events, and destroys it leaving no child', async () => {
    const r = rig([S1]);
    const { agySessionId } = await r.manager.create('yc-1', { cwd: tmp, modelId: MODEL });
    expect(agySessionId).toBe('d440a9b2-8fc0-413f-bea5-73af05266cf1');
    expect(r.manager.has('yc-1')).toBe(true);
    expect(await r.manager.send('yc-1', 'hello')).toEqual({ status: 'delivered', steered: false });
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(r.events.every((e) => e.sessionId === 'yc-1')).toBe(true);
    const pid = pidOf(r.clients[0]);
    await r.manager.destroy('yc-1');
    expect(r.manager.has('yc-1')).toBe(false);
    expect(pidGone(pid)).toBe(true);
  });

  it('attachments go to agy after the words, and neither the chat line nor the saved chat holds them', async () => {
    const store = new AgyStore(path.join(tmp, 'store-attachments'));
    const r = rig([S1], { store });
    await r.manager.create('yc-1', { cwd: tmp, modelId: MODEL });
    const picture = { type: 'image', mimeType: 'image/png', data: 'UElDVFVSRQ==' };
    await r.manager.send('yc-1', '/a.png look', [picture]);
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(r.sent().find((m) => m.method === 'session/prompt')?.params.prompt).toEqual([{ type: 'text', text: '/a.png look' }, picture]);
    await r.manager.destroy('yc-1');
    const saved = await store.readEvents(tmp, 'yc-1');
    expect(saved.filter((e) => e.type === 'user-message').map((e) => e.data)).toEqual([{ text: '/a.png look' }]);
    expect(JSON.stringify([r.events, saved])).not.toContain(picture.data);
  });

  it('answers not-sent for a chat it does not own, and stop is false', async () => {
    const r = rig([S1]);
    expect(await r.manager.send('nope', 'hi')).toMatchObject({ status: 'not-sent' });
    expect(r.manager.stop('nope')).toBe(false);
  });

  it('stop is false while idle', async () => {
    const r = rig([S1]);
    await r.manager.create('yc-1', { cwd: tmp, modelId: MODEL });
    expect(r.manager.stop('yc-1')).toBe(false);
  });

  it('reports not-installed (typed) when agy cannot be found, and spawns nothing', async () => {
    const r = rig([S1], { resolveCommand: (c) => c });
    await expect(r.manager.create('yc-1', { cwd: tmp })).rejects.toMatchObject({ name: 'AgyCreateError', code: 'not-installed' });
    expect(r.clients).toHaveLength(0);
    expect(r.manager.has('yc-1')).toBe(false);
  });

  it('maps an ACP -32000 answer to auth-required, and any other failure to start-failed (never a guessed sign-out)', async () => {
    const signedOut = script(out('initialize', 1), res(1), out('session/new', 2),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } } });
    const a = rig([signedOut]);
    await expect(a.manager.create('yc-1', { cwd: tmp })).rejects.toMatchObject({ code: 'auth-required' });
    expect(a.manager.has('yc-1')).toBe(false);
    const broken = script(out('initialize', 1), { dir: 'in', msg: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } } });
    const b = rig([broken]);
    await expect(b.manager.create('yc-1', { cwd: tmp })).rejects.toMatchObject({ code: 'start-failed' });
  });

  it('a start refused with a link in the answer: the longer sign-in wording is still signed out, and the link reaches no screen', async () => {
    const refuse = (message: string) => script(out('initialize', 1), res(1), out('session/new', 2), { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32000, message } } });
    const failure = async (message: string) => rig([refuse(message)]).manager.create('yc-1', { cwd: tmp }).catch((e) => e);
    const long = await failure('Authentication required. Please visit the URL to log in: https://accounts.google.com/x');
    expect(long).toMatchObject({ code: 'auth-required' });
    const other = await failure('Not allowed. See https://example.com/why');
    expect(other).toMatchObject({ code: 'start-failed' });
    for (const e of [long, other]) expect(`${e.message} ${e.detail ?? ''}`).not.toContain('://');
  });

  it('a duplicate create or resume is refused as already-open, leaves the live chat running, and is not a reason to tear anything down', async () => {
    const r = rig([S1]);
    await r.manager.create('yc-1', { cwd: tmp, modelId: MODEL });
    const pid = pidOf(r.clients[0]);
    const duplicate = await r.manager.create('yc-1', { cwd: tmp, modelId: MODEL }).catch((e) => e);
    expect(duplicate).toMatchObject({ name: 'AgyAlreadyOpenError', code: 'start-failed', message: 'This Antigravity chat is already open.' });
    expect(shouldTearDownAfterFailedStart(duplicate)).toBe(false);
    const resumed = await r.manager.resume('yc-1').catch((e) => e);
    expect(shouldTearDownAfterFailedStart(resumed)).toBe(false);
    expect(r.manager.has('yc-1')).toBe(true);
    expect(pidGone(pid)).toBe(false);
    expect(await r.manager.send('yc-1', 'still there?')).toEqual({ status: 'delivered', steered: false });
    expect(shouldTearDownAfterFailedStart(new Error('boom'))).toBe(true);
  });

  it('destroyAll closes every chat and leaves no child, and two chats stay independent', async () => {
    const r = rig([S1]);
    await r.manager.create('a', { cwd: tmp, modelId: MODEL });
    await r.manager.create('b', { cwd: tmp, modelId: MODEL });
    const pids = r.clients.map(pidOf);
    expect(new Set(pids).size).toBe(2);
    await r.manager.destroyAll();
    expect(r.manager.has('a') || r.manager.has('b')).toBe(false);
    expect(pids.every(pidGone)).toBe(true);
  });
});

describe('AgyManager permissions', () => {
  it('a message sent while a card waits is held back, says why, and is never shown or written to agy', async () => {
    const r = rig([askScript({ CommandLine: 'ls' })]);
    await r.manager.create('yc-1', { cwd: tmp });
    void r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.hooks).toHaveLength(1));
    expect(await r.manager.send('yc-1', 'and this')).toMatchObject({ status: 'not-sent', refused: true, cardWaiting: true });
    expect(r.events.filter((e) => e.type === 'user-message').map((e) => e.data.text)).toEqual(['go']);
    expect(r.sent().filter((m) => m.method === 'session/prompt')).toHaveLength(1);
    r.manager.respondPermission(r.hooks[0].payload._requestId as string, { decision: { behavior: 'allow' } });
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    void r.manager.send('yc-1', 'now'); // answered: nothing is held back any more
    await vi.waitFor(() => expect(r.sent().filter((m) => m.method === 'session/prompt')).toHaveLength(2));
  });

  it('a card that opens just as a message goes out: agy turns it down, and the reason is still the card', async () => {
    // Hand-built order (not observed): the message is written first, then agy asks, then it refuses the message.
    const at = script(
      out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3), out('session/prompt', 4),
      { dir: 'in', msg: { jsonrpc: '2.0', id: '1', method: 'session/request_permission', params: { sessionId: 'S',
        toolCall: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', kind: 'execute', title: 'a tool', rawInput: { CommandLine: 'ls' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } } },
      { dir: 'in', msg: { jsonrpc: '2.0', id: 4, error: { code: -32603, message: "Can't add this prompt to session S" } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: '1' } }, res(3, { stopReason: 'end_turn' }));
    const r = rig([at]);
    await r.manager.create('yc-1', { cwd: tmp });
    void r.manager.send('yc-1', 'go');
    expect(await r.manager.send('yc-1', 'and this')).toMatchObject({ status: 'not-sent', refused: true, cardWaiting: true });
    expect(r.sides).toContainEqual(expect.objectContaining({ kind: 'message-undelivered', text: 'and this' }));
  });

  const ECHO = { CommandLine: 'echo hi' };
  const cardFor = (r: Rig) => r.hooks.find((h) => h.type === 'PermissionRequest');
  const answerOf = (r: Rig) => r.sent().find((m) => m.result && m.id === '1')?.result;
  async function ask(over: Partial<AgyManagerDeps> = {}, input: Record<string, unknown> = ECHO, kind = 'execute') {
    const r = rig([askScript(input, kind)], over);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    return r;
  }
  const allowRule = (pattern: string) => ({ rulesFor: async () => [{ tool: 'Bash', pattern, action: 'allow' as const, match: 'exact' as const }], remember: async () => undefined });

  it('publishes the native card shape and answers Allow with the agent\'s own allow option', async () => {
    const r = await ask();
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)).toMatchObject({ sessionId: 'yc-1', payload: { _requestId: expect.stringMatching(/^agy-/), tool_name: 'Bash', tool_input: { command: 'echo hi' }, denyListed: false, external: false } });
    expect(r.manager.respondPermission(askId(r), { decision: { behavior: 'allow' } })).toBe(true);
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(answerOf(r)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionResolved', payload: { _requestId: askId(r) } });
  });

  it('answers Deny with the deny option, and any other answer as cancelled', async () => {
    const d = await ask();
    await vi.waitFor(() => expect(cardFor(d)).toBeTruthy());
    d.manager.respondPermission(askId(d), { decision: { behavior: 'deny' } });
    await vi.waitFor(() => expect(answerOf(d)).toBeTruthy());
    expect(answerOf(d)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    const c = await ask();
    await vi.waitFor(() => expect(cardFor(c)).toBeTruthy());
    c.manager.respondPermission(askId(c), { decision: { behavior: 'maybe' } });
    await vi.waitFor(() => expect(answerOf(c)).toBeTruthy());
    expect(answerOf(c)).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('is false for an id that is not an open Antigravity ask (the caller tries the hook relay next)', async () => {
    const r = rig([S1]);
    expect(r.manager.respondPermission('native-1', { decision: { behavior: 'allow' } })).toBe(false);
  });

  it('auto-answers from a remembered rule without drawing a card', async () => {
    const r = await ask({ rules: allowRule('echo hi') });
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(answerOf(r)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(cardFor(r)).toBeUndefined();
  });

  it('a secret-file floor beats a remembered rule: the card is still drawn, with no Always allow', async () => {
    const cmd = 'cat ~/.ssh/id_rsa';
    const r = await ask({ rules: allowRule(cmd) }, { CommandLine: cmd });
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)!.payload).toMatchObject({ floorStop: expect.stringMatching(/secret/) });
    expect(cardFor(r)!.payload.permission_suggestions).toBeUndefined();
    expect(answerOf(r)).toBeUndefined();
  });

  it('a removal floor beats a remembered rule', async () => {
    const cmd = 'rm -rf ~';
    const r = await ask({ rules: allowRule(cmd) }, { CommandLine: cmd });
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)!.payload.floorStop).toBeTruthy();
  });

  it('Always allow saves a rule for this command', async () => {
    const saved: unknown[] = [];
    const r = await ask({ rules: { rulesFor: async () => [], remember: async (_c, rule) => { saved.push(rule); } } });
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)!.payload.permission_suggestions).toContain('agy:always-allow');
    r.manager.respondPermission(askId(r), { decision: { behavior: 'allow' }, updatedPermissions: ['agy:always-allow'] });
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ tool: 'Bash', pattern: 'echo hi', action: 'allow' });
  });

  it('a command agy did not state (only a title) is not rememberable and never auto-approved', async () => {
    const saved: unknown[] = [];
    const rules = { rulesFor: async () => [{ tool: 'Bash', pattern: '', action: 'allow' as const, match: 'exact' as const }], remember: async (_c: string, rule: unknown) => { saved.push(rule); } };
    const r = await ask({ rules }, {}); // rawInput {} on an execute call whose title is 'a tool'
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)!.payload.tool_name).not.toBe('Bash');
    expect(cardFor(r)!.payload.tool_input).not.toHaveProperty('command');
    expect(cardFor(r)!.payload.permission_suggestions).toBeUndefined();
    expect(answerOf(r)).toBeUndefined();
    r.manager.respondPermission(cardFor(r)!.payload._requestId as string, { decision: { behavior: 'allow' }, updatedPermissions: ['agy:always-allow'] });
    await vi.waitFor(() => expect(answerOf(r)).toBeTruthy());
    expect(saved).toEqual([]);
  });

  it('a file edit with no known path is treated as outside the folder: no Always allow, never remembered', async () => {
    const r = await ask({}, {}, 'edit'); // an edit call with no path anywhere
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)!.payload).toMatchObject({ external: true });
    expect(cardFor(r)!.payload.permission_suggestions).toBeUndefined();
  });

  it('marks a command on the deny-list (and a floor) as denyListed on its card', async () => {
    const push = await ask({}, { CommandLine: 'git push origin main' });
    await vi.waitFor(() => expect(cardFor(push)).toBeTruthy());
    expect(cardFor(push)!.payload.denyListed).toBe(true);
    const plain = await ask();
    await vi.waitFor(() => expect(cardFor(plain)).toBeTruthy());
    expect(cardFor(plain)!.payload.denyListed).toBe(false);
  });

  it('keeps Antigravity rules in their own bucket, labelled by scope, apart from native chats of the same folder', async () => {
    const asked: string[] = []; const savedAt: string[] = [];
    const rules = { rulesFor: async (cwd: string) => { asked.push(cwd); return []; }, remember: async (cwd: string) => { savedAt.push(cwd); } };
    const r = await ask({ rules });
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    r.manager.respondPermission(cardFor(r)!.payload._requestId as string, { decision: { behavior: 'allow' }, updatedPermissions: ['agy:always-allow'] });
    await vi.waitFor(() => expect(savedAt).toHaveLength(1));
    expect(asked[0]).toBe(agyRuleScope(tmp));
    expect(savedAt[0]).toBe(asked[0]);
    expect(asked[0]).toMatch(/^antigravity:[0-9a-f]{16}:/);
  });

  it('two chats whose agy asks carry the same JSON-RPC id never answer each other', async () => {
    // WHY: agy numbers its asks per process, so every chat's first ask is id 1; the card's id must be unique across chats.
    const r = rig([askScript(ECHO)]);
    await r.manager.create('a', { cwd: tmp });
    await r.manager.create('b', { cwd: tmp });
    await r.manager.send('a', 'go'); await r.manager.send('b', 'go');
    await vi.waitFor(() => expect(r.hooks.filter((h) => h.type === 'PermissionRequest')).toHaveLength(2));
    const cardOf = (id: string) => r.hooks.find((h) => h.type === 'PermissionRequest' && h.sessionId === id)!.payload._requestId as string;
    expect(cardOf('a')).not.toBe(cardOf('b'));
    expect(r.manager.respondPermission(cardOf('b'), { decision: { behavior: 'allow' } })).toBe(true);
    await vi.waitFor(() => expect(r.sent(1).some((m) => m.id === '1' && m.result)).toBe(true));
    expect(r.sent(0).some((m) => m.id === '1' && m.result)).toBe(false); // chat a's ask is still waiting for ITS card
    expect(r.manager.respondPermission(cardOf('a'), { decision: { behavior: 'deny' } })).toBe(true);
    await vi.waitFor(() => expect(r.sent(0).find((m) => m.id === '1')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } }));
  });

  it('an ask whose handling throws is answered cancelled and logged, never left waiting', async () => {
    const logs: string[] = [];
    const rules = { rulesFor: async () => [], remember: async () => undefined };
    let first = true; let asked = '';
    const r = rig([askScript(ECHO)], {
      rules, log: (m) => logs.push(m),
      publish: { transcript: () => undefined, side: () => undefined, hook: (h) => { if (h.type === 'PermissionRequest' && first) { first = false; asked = h.payload._requestId as string; throw new Error('publisher broke'); } } },
    });
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(answerOf(r)).toEqual({ outcome: { outcome: 'cancelled' } }));
    expect(logs).toContain('agy permission ask failed; answered cancelled');
    expect(r.manager.respondPermission(asked, { decision: { behavior: 'allow' } })).toBe(false); // nothing waits for an answer any more
  });

  it('stop with a card open expires the card and answers agy cancelled', async () => {
    const r = await ask();
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(r.manager.stop('yc-1')).toBe(true);
    expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionExpired', payload: { _requestId: askId(r) } });
    expect(r.manager.respondPermission(askId(r), { decision: { behavior: 'allow' } })).toBe(false); // nothing waits for an answer any more
    await vi.waitFor(() => expect(answerOf(r)).toEqual({ outcome: { outcome: 'cancelled' } }));
  });

  it('a card still open when the host goes idle at turn end is expired, not left on screen', async () => {
    // agy ends the turn (end_turn) while the ask is still unanswered: the card can no longer do anything.
    const endsEarly = script(
      out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3),
      { dir: 'in', msg: { jsonrpc: '2.0', id: '1', method: 'session/request_permission', params: { sessionId: 'S',
        toolCall: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', kind: 'execute', title: 't', rawInput: ECHO },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } } },
      res(3, { stopReason: 'cancelled' }),
    );
    const r = rig([endsEarly]);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionExpired', payload: { _requestId: askId(r) } }));
    expect(r.manager.respondPermission(askId(r), { decision: { behavior: 'allow' } })).toBe(false); // nothing waits for an answer any more
  });

  it('destroy with a card open expires the card and answers agy cancelled', async () => {
    const r = await ask();
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    await r.manager.destroy('yc-1');
    expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionExpired', payload: { _requestId: askId(r) } });
    expect(answerOf(r)).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});

// ---- persistence and resume: our own lane is the source of truth; the fake agy answers resume/load/new ----
describe('AgyManager persistence and resume', () => {
  const upd = (kind: string, text: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: kind, content: { type: 'text', text } } } } });
  const fail = (id: number, code: number, message: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, error: { code, message } } });
  /** A fresh chat: new session S, one prompt answered with `reply`. */
  const freshChat = (reply = 'hello back') => script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3), upd('agent_message_chunk', reply), res(3, { stopReason: 'end_turn' }));
  /** A resumed chat that then answers one prompt (prompt is request 3 after initialize + resume). */
  const resumedChat = (reply = 'welcome back') => script(out('initialize', 1), res(1), out('session/resume', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3), upd('agent_message_chunk', reply), res(3, { stopReason: 'end_turn' }));
  const newStore = (home = path.join(tmp, `home-${counter++}`)) => ({ home, store: new AgyStore(home) });
  const texts = (events: TranscriptEvent[]) => events.map((e) => `${e.type}:${(e.data as { text?: string }).text ?? ''}`);

  async function chatOnce(store: AgyStore, id = 'yc-1', cwd = tmp, said = 'hi there') {
    const r = rig([freshChat()], { store });
    await r.manager.create(id, { cwd });
    expect(await r.manager.send(id, said)).toMatchObject({ status: 'delivered' });
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    await r.manager.destroy(id);
    return r;
  }

  it('writes the header and every shown event, and a restarted manager reads the same history back', async () => {
    const { store, home } = newStore();
    await chatOnce(store);
    const header = await store.readHeader(tmp, 'yc-1');
    expect(header).toMatchObject({ v: 1, provider: 'antigravity', sessionId: 'yc-1', acpSessionId: 'S', cwd: tmp });
    const restarted = new AgyStore(home); // a new process would build a new store on the same folder
    const saved = await restarted.readEvents(tmp, 'yc-1');
    expect(texts(saved)).toEqual(['user-message:hi there', 'assistant-text:hello back', 'turn-complete:']);
    expect(saved.map((e) => e.sessionId)).toEqual(['yc-1', 'yc-1', 'yc-1']);
  });

  it('knows a saved chat by its opening words, and by the name Antigravity gave it once there is one', async () => {
    const { store } = newStore();
    await chatOnce(store);
    const { manager } = rig([resumedChat()], { store });
    expect(await manager.savedName('yc-1')).toEqual({ opening: 'hi there' });
    await store.updateHeader(tmp, 'yc-1', { title: 'A greeting' });
    expect(await manager.savedName('yc-1')).toMatchObject({ title: 'A greeting' });
    expect(await manager.savedName('no-such-chat')).toEqual({});
  });

  // A chat synced from another device: the file sits in this device's folder for the project, line 1 names the other device's, and
  // this device holds no agy conversation id for it.
  it('runs a chat from another device in this device’s folder, starting agy’s conversation from the saved copy', async () => {
    const { store } = newStore();
    const here = fs.mkdtempSync(path.join(tmp, 'here-'));
    const theirs = '/home/other/proj';
    const file = store.pathFor(here, 'yc-1');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [{ v: 1, provider: 'antigravity', sessionId: 'yc-1', cwd: theirs, createdAt: 1 }, { type: 'user-message', sessionId: 'yc-1', uuid: 'u1', timestamp: 1, data: { text: 'from the laptop' } }].map((l) => `${JSON.stringify(l)}\n`).join(''));
    const r = rig([freshChat()], { store });
    expect(await r.manager.resume('yc-1', { cwd: here })).toMatchObject({ via: 'reseed', cwd: here });
    expect(r.sent().find((m) => m.method === 'session/new')!.params).toMatchObject({ cwd: here });
    expect(await r.manager.transcriptPathFor('yc-1')).toBe(file);
    await r.manager.destroy('yc-1');
  });

  it('resumes through session/resume under the same chat id, then keeps appending to the same file', async () => {
    const { store } = newStore();
    await chatOnce(store);
    const r = rig([resumedChat()], { store });
    expect(await r.manager.resume('yc-1')).toMatchObject({ via: 'resume', agySessionId: 'S', cwd: tmp });
    expect(r.sent().find((m) => m.method === 'session/resume')!.params).toMatchObject({ sessionId: 'S' });
    expect(r.sent().some((m) => m.method === 'session/new')).toBe(false);
    await r.manager.send('yc-1', 'again');
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    await r.manager.destroy('yc-1');
    expect(texts(await store.readEvents(tmp, 'yc-1'))).toEqual([
      'user-message:hi there', 'assistant-text:hello back', 'turn-complete:', 'user-message:again', 'assistant-text:welcome back', 'turn-complete:',
    ]);
  });

  it('falls back to session/load when resume is refused, without replaying the old turns into the chat or the file', async () => {
    const { store } = newStore();
    await chatOnce(store);
    const viaLoad = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32601, 'no resume'), out('session/load', 3),
      upd('user_message_chunk', 'hi there'), upd('agent_message_chunk', 'hello back'), res(3, { sessionId: 'S' }));
    const r = rig([viaLoad], { store });
    expect(await r.manager.resume('yc-1')).toMatchObject({ via: 'load' });
    await r.manager.destroy('yc-1');
    expect(r.events).toEqual([]);
    expect(await store.readEvents(tmp, 'yc-1')).toHaveLength(3);
  });

  it('re-seeds a new agy session from our saved copy when agy no longer has the conversation, and says so once', async () => {
    const { store } = newStore();
    await chatOnce(store);
    // The fake replays one script per process: the first process refuses resume/load and closes; the second serves the new session.
    const refusing = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32002, 'unknown'), out('session/load', 3), fail(3, -32002, 'unknown'));
    const fresh = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'NEW' }), out('session/prompt', 3), upd('agent_message_chunk', 'carrying on'), res(3, { stopReason: 'end_turn' }));
    const r = rig([refusing, fresh], { store });
    expect(await r.manager.resume('yc-1')).toMatchObject({ via: 'reseed', agySessionId: 'NEW' });
    const newParams = r.sent(1).find((m) => m.method === 'session/new')!.params;
    const seed = newParams._meta.antigravity.systemPrompt.append as string;
    expect(seed).toContain('User: hi there');
    expect(seed).toContain('Assistant: hello back');
    expect(r.sides.filter((u) => u.kind === ('context-restored' as never))).toEqual([{ kind: 'context-restored', included: 2, omitted: 0 }]);
    expect(r.events).toEqual([]); // history is not published again
    expect((await store.readHeader(tmp, 'yc-1'))?.acpSessionId).toBe('NEW'); // the header follows the new conversation
    await r.manager.send('yc-1', 'go on');
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    await r.manager.destroy('yc-1');
    expect(texts(await store.readEvents(tmp, 'yc-1')).slice(0, 3)).toEqual(['user-message:hi there', 'assistant-text:hello back', 'turn-complete:']);
  });

  it('after a crash, a send whose conversation agy has lost starts a new one seeded from our saved copy', async () => {
    const { store } = newStore();
    const first = freshChat('hello back');
    const refusing = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32002, 'unknown'), out('session/load', 3), fail(3, -32002, 'unknown'));
    const fresh = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'NEW' }), out('session/prompt', 3), upd('agent_message_chunk', 'carrying on'), res(3, { stopReason: 'end_turn' }));
    const r = rig([first, refusing, fresh], { store });
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'hi there');
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    const exited = new Promise<void>((resolve) => r.clients[0].once('exit', () => resolve()));
    process.kill(pidOf(r.clients[0]), 'SIGKILL');
    await exited;
    expect(await r.manager.send('yc-1', 'go on')).toEqual({ status: 'delivered', steered: false });
    const seed = r.sent(2).find((m) => m.method === 'session/new')!.params._meta.antigravity.systemPrompt.append as string;
    expect(seed).toContain('hi there');
    expect(seed).toContain('hello back');
    expect(r.sides.filter((u) => u.kind === ('context-restored' as never))).toEqual([{ kind: 'context-restored', included: 2, omitted: 0 }]);
    await vi.waitFor(() => expect(types(r).filter((t) => t === 'turn-complete')).toHaveLength(2));
  });

  it('a message agy refuses is taken out of the saved copy again and reported to the screen', async () => {
    const { store } = newStore();
    const refusing = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3), fail(3, -32603, 'nope'));
    const r = rig([refusing], { store });
    await r.manager.create('yc-1', { cwd: tmp });
    expect(await r.manager.send('yc-1', 'hello')).toMatchObject({ status: 'not-sent' });
    const line = r.events.find((e) => e.type === 'user-message')!;
    expect(r.sides).toContainEqual({ kind: 'message-undelivered', uuid: line.uuid, text: 'hello' });
    await vi.waitFor(async () => expect((await store.readEvents(tmp, 'yc-1')).filter((e) => e.type === 'user-message')).toEqual([]));
  });

  it('a signed-out answer to resume is auth-required, not "gone": no new conversation is started', async () => {
    const { store } = newStore();
    await chatOnce(store);
    const signedOut = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32000, 'Authentication required'));
    const r = rig([signedOut], { store });
    await expect(r.manager.resume('yc-1')).rejects.toMatchObject({ code: 'auth-required' });
    expect(r.manager.has('yc-1')).toBe(false);
    expect(r.sent().some((m) => m.method === 'session/new')).toBe(false);
  });

  it('a named chat whose reopening fails leaves nothing of itself behind', async () => {
    const { store } = newStore();
    await chatOnce(store);
    await store.updateHeader(tmp, 'yc-1', { title: 'My chat' });
    const signedOut = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32000, 'Authentication required'));
    const r = rig([signedOut], { store });
    await expect(r.manager.resume('yc-1')).rejects.toMatchObject({ code: 'auth-required' });
    // WHY a look inside: nothing on screen shows this map; a leftover entry per failed chat would only grow.
    expect((r.manager as unknown as { namedBy: Map<string, string> }).namedBy.has('yc-1')).toBe(false);
  });

  it('answers no-saved-chat for an id with no lane file, and still-open chats refuse a second open', async () => {
    const { store } = newStore();
    const r = rig([freshChat()], { store });
    await expect(r.manager.resume('never-existed')).rejects.toMatchObject({ code: 'no-saved-chat' });
    await r.manager.create('yc-1', { cwd: tmp });
    await expect(r.manager.resume('yc-1')).rejects.toMatchObject({ code: 'start-failed' });
  });

  it('survives a torn last line: the chat resumes and the next line starts clean', async () => {
    const { store } = newStore();
    await chatOnce(store);
    await store.flush(tmp, 'yc-1'); // settle: every accepted write has landed before the file is torn
    fs.appendFileSync(store.pathFor(tmp, 'yc-1'), '{"type":"assistant-text","sessionId":"yc-1","data":{"te');
    const r = rig([resumedChat()], { store });
    await r.manager.resume('yc-1');
    await r.manager.send('yc-1', 'after the tear');
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    await r.manager.destroy('yc-1');
    expect(texts(await store.readEvents(tmp, 'yc-1')).filter((t) => t.startsWith('user-message'))).toEqual(['user-message:hi there', 'user-message:after the tear']);
  });

  it('lists two chats from the lane, newest first; a destroyed chat is still listed and resumable', async () => {
    const { store } = newStore();
    await chatOnce(store, 'a', tmp, 'first chat');
    await chatOnce(store, 'b', tmp, 'second chat');
    fs.utimesSync(store.pathFor(tmp, 'a'), new Date(1000), new Date(1000));
    const listed = await new AgyManager({ store }).listSaved();
    expect(listed.map((e) => e.sessionId)).toEqual(['b', 'a']);
    const r = rig([resumedChat()], { store });
    expect(await r.manager.resume('a')).toMatchObject({ via: 'resume' });
  });

  it('a start failure for the program itself maps to its own stable code', async () => {
    const { store } = newStore();
    const r = rig([freshChat()], { store, resolveCommand: () => 'agy' });
    await expect(r.manager.create('yc-1', { cwd: tmp })).rejects.toMatchObject({ code: 'not-installed' });
    // A program that starts and leaves before answering initialize: agy exiting before the chat opened.
    const leaves = rig([freshChat()], { store, hostOptions: () => ({ clientFactory: (options) => new AgyAcpClient({ ...options, binaryPath: process.execPath, args: ['-e', 'process.exit(3)'], closeGraceMs: 5000 }) }) });
    await expect(leaves.manager.create('yc-2', { cwd: tmp })).rejects.toMatchObject({ code: 'crashed-on-start' });
    // A program the operating system cannot start at all.
    const missing = rig([freshChat()], { store, hostOptions: () => ({ clientFactory: (options) => new AgyAcpClient({ ...options, binaryPath: path.join(tmp, 'no-such-program'), closeGraceMs: 5000 }) }) });
    await expect(missing.manager.create('yc-3', { cwd: tmp })).rejects.toMatchObject({ code: 'spawn-failed' });
  });

  it('Antigravity removed, moved or reinstalled while the app runs is found again, by new chats and by an open one', async () => {
    const { store } = newStore();
    const program = (name: string) => { const file = path.join(tmp, name); fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 }); return file; };
    let where = program('agy-old');
    const used: unknown[] = [];
    const scripts = [freshChat(), resumedChat()];
    const r = rig([], { store, resolveCommand: () => where, hostOptions: () => ({ clientFactory: (o) => { used.push(o.binaryPath); return new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, scripts[used.length - 1]], closeGraceMs: 5000 }); } }) });
    await r.manager.create('yc-1', { cwd: tmp });
    expect(used).toEqual([where]);
    fs.rmSync(where);
    where = path.join(tmp, 'agy-gone');
    expect(await r.manager.findAgy()).toBeNull();
    expect(r.manager.status().state).toBe('not-installed');
    where = program('agy-new');
    expect(await r.manager.findAgy()).toBe(where);
    // The open chat's agy ends; its next message starts the one that is there now.
    await (r.manager as unknown as { hosts: Map<string, { client: AgyAcpClient }> }).hosts.get('yc-1')!.client.close();
    expect(await r.manager.send('yc-1', 'still there?')).toMatchObject({ status: 'delivered' });
    expect(used).toEqual([path.join(tmp, 'agy-old'), where]);
  });

  it('a project folder that is gone is named, when the chat is reopened and when an open chat needs a new agy; putting it back is enough', async () => {
    const { store } = newStore();
    const cwd = fs.mkdtempSync(path.join(tmp, 'project-'));
    const away = `${cwd}-moved`;
    const words = `This chat's folder wasn't found at ${cwd}. Put it back, then try again.`;
    await chatOnce(store, 'a', cwd, 'hello');
    fs.renameSync(cwd, away);
    const r = rig([resumedChat(), resumedChat()], { store });
    await expect(r.manager.resume('a')).rejects.toMatchObject({ code: 'folder-missing', message: expect.stringContaining(words) });
    fs.renameSync(away, cwd);
    expect(await r.manager.resume('a')).toMatchObject({ via: 'resume' });
    // The open chat's agy goes away, and the folder with it.
    await r.clients.at(-1)!.close();
    fs.renameSync(cwd, away);
    expect(await r.manager.send('a', 'still there?')).toMatchObject({ status: 'not-sent' });
    expect((r.events.at(-1)!.data as { text: string }).text).toBe(words);
  });
});

describe('AgyPermissions when the publisher keeps failing', () => {
  it('answers agy cancelled and never lets the failure escape as a rejection', async () => {
    const answers: unknown[] = [];
    const logs: string[] = [];
    const perms = new AgyPermissions({
      answer: (_s, _r, a) => { answers.push(a); return true; }, hook: () => { throw new Error('publisher broke'); },
      cwdOf: () => tmp, rulesFor: async () => [], remember: async () => undefined, log: (m) => logs.push(m),
    });
    const ask = { requestId: 'agy:yc-1:1', toolName: 'Bash', toolInput: { command: 'echo hi' }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }] };
    await expect(perms.onAsk('yc-1', ask as never)).resolves.toBeUndefined();
    expect(answers).toEqual(['cancelled']);
    expect(logs).toContain('agy permission ask failed; answered cancelled');
  });
});

describe('AgyManager orphan sweep', () => {
  it('hands the launch sweep to the orphan guard and never throws', async () => {
    const m = new AgyManager({ orphanGroups: { sweepStale: async () => [4242] } as never });
    expect(await m.sweepOrphans()).toEqual([4242]);
    expect(await new AgyManager({ orphanGroups: { sweepStale: async () => { throw new Error('x'); } } as never }).sweepOrphans()).toEqual([]);
    expect(await new AgyManager({}).sweepOrphans()).toEqual([]);
  });
});

describe('AgyManager models and status', () => {
  const list = [{ id: 'model', currentValue: 'm-1', options: [{ value: 'm-1', name: 'Model One' }, { value: 'm-2', name: 'Model Two' }] }];
  const probeScript = () => script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'P', configOptions: list }), out('session/close', 3), res(3));
  const cacheIn = () => new AgyModelCache(path.join(fs.mkdtempSync(path.join(tmp, 'cache-')), 'agy-models.json'));
  const countNew = (r: Rig) => r.clients.length;

  it('saves the models agy named when a chat starts, and its status becomes ready', async () => {
    const modelCache = cacheIn();
    const r = rig([S1], { modelCache });
    expect(r.manager.status().state).toBe('unknown');
    await r.manager.create('yc-1', { cwd: tmp });
    await vi.waitFor(async () => expect((await modelCache.read())?.families.length).toBe(8));
    expect((await modelCache.read())?.families[0]).toMatchObject({ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }); // families, not the 20 composite ids
    expect(r.manager.status().state).toBe('ready');
  });

  it('with no saved list it probes ONCE (initialize, session/new, close), kills the child, and never probes again', async () => {
    const modelCache = cacheIn();
    const r = rig([probeScript()], { modelCache });
    const [a, b] = await Promise.all([modelsWhenKnown(r.manager), modelsWhenKnown(r.manager)]);
    expect(a?.families.map((m) => m.name)).toEqual(['Model One', 'Model Two']);
    expect(b).toEqual(a);
    expect(countNew(r)).toBe(1); // two concurrent asks share one probe
    await vi.waitFor(() => expect(pidGone(pidOf(r.clients[0]))).toBe(true));
    expect(r.sent().map((m) => m.method)).toEqual(['initialize', 'session/new', 'session/close']);
    expect(r.manager.status().state).toBe('ready');
    expect((await modelsWhenKnown(r.manager))?.current.family).toBe('m-1');
    expect(countNew(r)).toBe(1); // a saved list is never probed over
  });

  it('a signed-out probe is remembered as signed-out, answers no list, and is not retried at once', async () => {
    const signedOut = script(out('initialize', 1), res(1), out('session/new', 2),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } } });
    let clock = 1000;
    const r = rig([signedOut], { modelCache: cacheIn(), now: () => clock });
    expect(await modelsWhenKnown(r.manager)).toBeNull();
    expect(r.manager.status()).toEqual({ state: 'signed-out', at: 1000 });
    clock += 1000;
    expect(await modelsWhenKnown(r.manager)).toBeNull();
    expect(countNew(r)).toBe(1);
  });

  it('another failure (not -32000) never says signed-out', async () => {
    const broken = script(out('initialize', 1), { dir: 'in', msg: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } } });
    const r = rig([broken], { modelCache: cacheIn() });
    expect(await modelsWhenKnown(r.manager)).toBeNull();
    expect(r.manager.status().state).toBe('unknown');
  });

  it('a missing agy is not-installed, and nothing is spawned for it', async () => {
    const r = rig([probeScript()], { modelCache: cacheIn(), resolveCommand: (c) => c });
    expect(await modelsWhenKnown(r.manager)).toBeNull();
    expect(r.manager.status().state).toBe('not-installed');
    expect(countNew(r)).toBe(0);
  });

  it('a later successful start replaces an earlier signed-out observation', async () => {
    const signedOut = script(out('initialize', 1), res(1), out('session/new', 2),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } } });
    const r = rig([signedOut, S1]);
    await expect(r.manager.create('a', { cwd: tmp })).rejects.toMatchObject({ code: 'auth-required' });
    expect(r.manager.status().state).toBe('signed-out');
    await r.manager.create('b', { cwd: tmp });
    expect(r.manager.status().state).toBe('ready');
  });
});

describe('AgyManager.modelsNow', () => {
  it('answers at once with no list and starts the one probe; the next ask finds the saved list', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'now-'));
    const modelCache = new AgyModelCache(path.join(dir, 'agy-models.json'));
    const s = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'P', configOptions: configOptions('m', 'M') }), out('session/close', 3), res(3));
    const r = rig([s], { modelCache });
    expect(await r.manager.modelsNow()).toEqual({ data: null, probing: true });
    await vi.waitFor(async () => expect((await r.manager.modelsNow()).data?.families).toEqual([{ id: 'm', name: 'M', levels: [] }]));
    expect(r.clients).toHaveLength(1);
  });

  it('a list read that is not for a screen showing Antigravity starts nothing, with or without a saved list', async () => {
    const modelCache = new AgyModelCache(path.join(fs.mkdtempSync(path.join(tmp, 'quiet-')), 'agy-models.json'));
    const r = rig([], { modelCache });
    expect(await r.manager.savedModels()).toEqual({ data: null, probing: false });
    await modelCache.record({ sessionId: 'x', configOptions: configOptions('m', 'M') } as never);
    expect((await r.manager.savedModels()).data?.families.map((f) => f.id)).toEqual(['m']);
    expect(r.clients).toHaveLength(0);
  });

  it('the first screen that shows Antigravity since the app started checks the sign-in once, behind the saved list', async () => {
    const modelCache = new AgyModelCache(path.join(fs.mkdtempSync(path.join(tmp, 'shown-')), 'agy-models.json'));
    await modelCache.record({ sessionId: 'x', configOptions: configOptions('m', 'M') } as never);
    const r = rig([script(out('initialize', 1), res(1), out('session/list', 2), res(2, { sessions: [] }))], { modelCache });
    expect(r.manager.status().state).toBe('unknown');
    expect(await r.manager.modelsNow()).toMatchObject({ data: { families: [{ id: 'm' }] }, probing: false });
    await vi.waitFor(() => expect(r.manager.status().state).toBe('ready'));
    await r.manager.modelsNow();
    expect(r.clients).toHaveLength(1);
  });
});

describe('AgyManager.modelsNow with no agy on this computer', () => {
  it('says not installed on the first answer, so the row is never offered', async () => {
    const manager = new AgyManager({ resolveCommand: () => 'agy' });
    await manager.modelsNow();
    expect(manager.status().state).toBe('not-installed');
  });
});

describe('AgyManager.modelsNow backoff and status decay', () => {
  const dir = () => fs.mkdtempSync(path.join(tmp, 'decay-'));
  const noModels = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'P', configOptions: [] }), out('session/close', 3), res(3));
  const signedOut = script(out('initialize', 1), res(1), out('session/new', 2),
    { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } } });
  const good = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'P', configOptions: configOptions('m', 'M') }), out('session/close', 3), res(3));

  it('an agy that offers zero models is probed once, not on every picker open', async () => {
    let clock = 1000;
    const r = rig([noModels], { modelCache: new AgyModelCache(path.join(dir(), 'agy-models.json')), now: () => clock });
    expect(await modelsWhenKnown(r.manager)).toBeNull();
    expect(r.clients).toHaveLength(1);
    clock += 1000;
    expect(await modelsWhenKnown(r.manager)).toBeNull();
    expect((await r.manager.modelsNow()).probing).toBe(false);
    expect(r.clients).toHaveLength(1); // each extra probe would leave another empty conversation in agy
    clock += 6 * 60_000;
    await modelsWhenKnown(r.manager);
    expect(r.clients).toHaveLength(2); // and it does look again after the backoff
  });

  it('a saved list does not stop a signed-out status from being re-checked, after the backoff and never while a chat starts', async () => {
    let clock = 1000;
    const modelCache = new AgyModelCache(path.join(dir(), 'agy-models.json'));
    await modelCache.record({ sessionId: 'x', configOptions: configOptions('old', 'Old') } as never);
    const r = rig([signedOut, good], { modelCache, now: () => clock });
    await expect(r.manager.create('a', { cwd: tmp })).rejects.toMatchObject({ code: 'auth-required' });
    expect(r.manager.status().state).toBe('signed-out');
    const started = r.clients.length;
    clock += 1000;
    await r.manager.modelsNow();
    expect(r.clients).toHaveLength(started); // inside the backoff: nothing spawned
    clock += 6 * 60_000;
    await r.manager.modelsNow();
    await vi.waitFor(() => expect(r.manager.status().state).toBe('ready'));
    expect(r.clients).toHaveLength(started + 1);
    await r.manager.modelsNow(); // ready: a saved list is read and nothing else happens
    expect(r.clients).toHaveLength(started + 1);
  });

  it('a sign-in check that fails for another reason is not tried again on every picker open, only after the backoff', async () => {
    let clock = 1000;
    const modelCache = new AgyModelCache(path.join(dir(), 'agy-models.json'));
    await modelCache.record({ sessionId: 'x', configOptions: configOptions('m', 'M') } as never);
    const broken = script(out('initialize', 1), res(1), out('session/list', 2), { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'Internal error' } } });
    const fine = script(out('initialize', 1), res(1), out('session/list', 2), res(2, { sessions: [] }));
    const r = rig([broken, fine], { modelCache, now: () => clock });
    await r.manager.modelsNow();
    await r.manager.account.status(true); // joins the check that is running
    expect(r.manager.status().state).toBe('unknown'); // a failure says nothing about the sign-in
    clock += 1000;
    expect((await r.manager.modelsNow()).data?.families.map((f) => f.id)).toEqual(['m']);
    expect(r.clients).toHaveLength(1);
    clock += 6 * 60_000;
    await r.manager.modelsNow();
    await vi.waitFor(() => expect(r.manager.status().state).toBe('ready'));
    expect(r.clients).toHaveLength(2);
  });

  it('a re-check never starts while a chat is starting', async () => {
    let clock = 1000;
    const modelCache = new AgyModelCache(path.join(dir(), 'agy-models.json'));
    await modelCache.record({ sessionId: 'x', configOptions: configOptions('old', 'Old') } as never);
    const r = rig([signedOut, S1], { modelCache, now: () => clock });
    await expect(r.manager.create('a', { cwd: tmp })).rejects.toMatchObject({ code: 'auth-required' });
    clock += 6 * 60_000;
    const creating = r.manager.create('b', { cwd: tmp });
    await r.manager.modelsNow(); // the start is in flight
    await creating;
    expect(r.clients).toHaveLength(2); // the signed-out start and the good start; no probe in between
    expect(r.manager.status().state).toBe('ready');
  });
});

describe('AgyManager.setModel (live model switch)', () => {
  const idle = () => script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/set_model', 3), res(3));
  const running = () => script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3),
    // WHY a first streamed chunk: that is what tells the host the prompt was accepted, so send() resolves while the turn is still running.
    { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } } },
    out('session/set_model', 4), res(4), res(3, { stopReason: 'end_turn' }));

  it('sets the model option for the chat, and the saved header follows so a resume reuses it', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const r = rig([idle()], { store });
    await r.manager.create('yc-1', { cwd: tmp, modelId: undefined });
    expect(await r.manager.setModel('yc-1', 'claude-opus-5-5-high')).toEqual({ status: 'switched' });
    expect(r.sent().find((m) => m.method === 'session/set_config_option')?.params).toEqual({ sessionId: 'S', configId: 'model', value: 'claude-opus-5-5-high' });
    expect((await store.locate('yc-1'))?.model).toBe('claude-opus-5-5-high');
  });

  it('works while a turn is running (the turn still ends normally) and later turns are stamped with the new model', async () => {
    const r = rig([running()]);
    await r.manager.create('yc-1', { cwd: tmp, modelId: undefined });
    expect(await r.manager.send('yc-1', 'go')).toMatchObject({ status: 'delivered' });
    expect(r.manager.isRunning('yc-1')).toBe(true);
    expect(await r.manager.setModel('yc-1', 'm-new')).toEqual({ status: 'switched' });
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(r.events.some((e) => e.type === 'user-interrupt' || e.type === 'session-error')).toBe(false);
    expect((r.events.find((e) => e.type === 'turn-complete') as any).data.model).toBe('m-new');
  });

  it("a refusal comes back as failed with agy's own message and changes nothing", async () => {
    const refuse = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/set_model', 3),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'unknown model nope' } } });
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const r = rig([refuse], { store });
    await r.manager.create('yc-1', { cwd: tmp, modelId: undefined });
    expect(await r.manager.setModel('yc-1', 'nope')).toEqual({ status: 'failed', reason: 'error', detail: expect.stringContaining('unknown model nope') });
    expect((await store.locate('yc-1'))?.model).toBeUndefined();
  });

  it('a chat that is not open is not-live', async () => {
    const r = rig([idle()]);
    expect(await r.manager.setModel('nope', 'm')).toEqual({ status: 'failed', reason: 'not-live' });
  });
});
