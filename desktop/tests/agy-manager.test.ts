import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyManager, type AgyManagerDeps } from '../src/main/agy/manager';
import type { AgySideUpdate } from '../src/main/agy/host';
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
function askScript(toolInput: Record<string, unknown>, kind = 'execute'): string {
  return script(
    out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3),
    { dir: 'in', msg: { jsonrpc: '2.0', id: '1', method: 'session/request_permission', params: { sessionId: 'S',
      toolCall: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', kind, title: 'a tool', rawInput: toolInput, args: toolInput },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: '1' } },
    res(3, { stopReason: 'end_turn' }),
  );
}

interface Rig {
  manager: AgyManager;
  events: TranscriptEvent[]; hooks: HookEvent[]; sides: AgySideUpdate[];
  clients: AgyAcpClient[];
  /** The lines the client of spawn `n` wrote (the fake's own log of what really crossed the pipe). */
  sent(n?: number): Array<Record<string, any>>;
}

/** `fixtures` is one script/recording per chat, in the order chats are created (the last one repeats). */
function rig(fixtures: string[], over: Partial<AgyManagerDeps> = {}): Rig {
  const events: TranscriptEvent[] = []; const hooks: HookEvent[] = []; const sides: AgySideUpdate[] = [];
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

describe('AgyManager lifecycle', () => {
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
  const ECHO = { CommandLine: 'echo hi' };
  const cardFor = (r: Rig) => r.hooks.find((h) => h.type === 'PermissionRequest');
  const answerOf = (r: Rig) => r.sent().find((m) => m.result && m.id === '1')?.result;
  async function ask(over: Partial<AgyManagerDeps> = {}, input: Record<string, unknown> = ECHO) {
    const r = rig([askScript(input)], over);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    return r;
  }
  const allowRule = (pattern: string) => ({ rulesFor: async () => [{ tool: 'Bash', pattern, action: 'allow' as const, match: 'exact' as const }], remember: async () => undefined });

  it('publishes the native card shape and answers Allow with the agent\'s own allow option', async () => {
    const r = await ask();
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)).toMatchObject({ sessionId: 'yc-1', payload: { _requestId: 'agy-1', tool_name: 'Bash', tool_input: { command: 'echo hi' }, denyListed: false, external: false } });
    expect(r.manager.respondPermission('agy-1', { decision: { behavior: 'allow' } })).toBe(true);
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(answerOf(r)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionResolved', payload: { _requestId: 'agy-1' } });
  });

  it('answers Deny with the deny option, and any other answer as cancelled', async () => {
    const d = await ask();
    await vi.waitFor(() => expect(cardFor(d)).toBeTruthy());
    d.manager.respondPermission('agy-1', { decision: { behavior: 'deny' } });
    await vi.waitFor(() => expect(answerOf(d)).toBeTruthy());
    expect(answerOf(d)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    const c = await ask();
    await vi.waitFor(() => expect(cardFor(c)).toBeTruthy());
    c.manager.respondPermission('agy-1', { decision: { behavior: 'maybe' } });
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

  it('Always allow saves a rule for this command; the switch off ignores rules and hides the button', async () => {
    const saved: unknown[] = [];
    const r = await ask({ rules: { rulesFor: async () => [], remember: async (_c, rule) => { saved.push(rule); } } });
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    expect(cardFor(r)!.payload.permission_suggestions).toEqual(['agy:always-allow']);
    r.manager.respondPermission('agy-1', { decision: { behavior: 'allow' }, updatedPermissions: ['agy:always-allow'] });
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ tool: 'Bash', pattern: 'echo hi', action: 'allow' });
    const off = await ask({ rules: allowRule('echo hi'), rememberedAllowEnabled: () => false });
    await vi.waitFor(() => expect(cardFor(off)).toBeTruthy());
    expect(cardFor(off)!.payload.permission_suggestions).toBeUndefined();
  });

  it('destroy with a card open expires the card and answers agy cancelled', async () => {
    const r = await ask();
    await vi.waitFor(() => expect(cardFor(r)).toBeTruthy());
    await r.manager.destroy('yc-1');
    expect(r.hooks.at(-1)).toMatchObject({ type: 'PermissionExpired', payload: { _requestId: 'agy-1' } });
    expect(answerOf(r)).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});
