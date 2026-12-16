import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpRpcError, AgyAcpClient, AgyProcessError, buildAgyEnv, type AgyExit } from '../src/main/agy/acp-client';
import { withoutInheritedSession } from '../src/main/inherited-session-env';
import type { AcpPermissionRequest } from '../src/main/agy/acp-types';
import { AcpTranslator, permissionOutcome } from '../src/main/agy/acp-translator';
import { FAKE_AGY, fixturePath, removeTempDirs, startFake, updatesOf, type FakeRun } from './helpers/agy-acp-harness';
import { recordedLines } from './helpers/agy-replay';

// The fake replays real agy 1.5.30 traffic (tests/fixtures/agy-acp/*.jsonl). Waiting is always on a promise or
// an event the client itself raises — never a sleep.

const runs: FakeRun[] = [];
function fake(...args: Parameters<typeof startFake>): FakeRun { const r = startFake(...args); runs.push(r); return r; }
afterEach(async () => { await Promise.all(runs.splice(0).map((r) => r.dispose())); removeTempDirs(); });

const translatorFor = () => new AcpTranslator({ sessionId: 'yc-1', now: () => 1000, newUuid: (() => { let n = 0; return () => `u${++n}`; })() });

describe('AgyAcpClient handshake and a streamed turn', () => {
  it('initializes with fs and terminal declined, then creates a session and sets the model', async () => {
    const run = fake('s1');
    const init = await run.client.initialize();
    expect(init.agentInfo?.name).toBe('Antigravity ACP Server');
    const session = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    expect(session.sessionId).toBe('d440a9b2-8fc0-413f-bea5-73af05266cf1');
    const sent = run.sent();
    expect(sent[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false }, elicitation: { form: {} } });
    expect(sent.map((m) => m.method)).toEqual(['initialize', 'session/new', 'session/set_model']);
    expect(sent[2].params).toEqual({ sessionId: session.sessionId, modelId: 'gemini-4-hydrogen-low' });
  });

  it('streams a reply and ends the turn with its stop reason and usage', async () => {
    const run = fake('s1');
    const tr = translatorFor();
    await run.client.initialize();
    const { sessionId } = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    tr.beginPrompt();
    const result = await run.client.prompt(sessionId, [{ type: 'text', text: 'Reply with exactly the word: pong' }]);
    expect(result.stopReason).toBe('end_turn');
    const translated = [...updatesOf(run).flatMap((u) => { const t = tr.update(u); return [t]; }), tr.endPrompt(result)];
    const events = translated.flatMap((t) => t.events);
    expect(events.map((e) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    expect(events[0].data).toMatchObject({ text: 'pong', partId: 'step-1' });
    expect(events[1].data).toMatchObject({ stopReason: 'end_turn', usage: { inputTokens: 9911, outputTokens: 16 } });
    expect(translated.flatMap((t) => t.side).some((s) => s.kind === 'usage' && s.size === 1048576)).toBe(true);
  });
});

describe('AgyAcpClient tool calls and permission asks', () => {
  async function runS2(handler: (request: AcpPermissionRequest) => unknown) {
    const run = fake('s2');
    const tr = translatorFor();
    const asks: ReturnType<AcpTranslator['permissionRequest']>[] = [];
    run.client.setRequestHandler((req) => {
      expect(req.method).toBe('session/request_permission');
      const ask = tr.permissionRequest(req.id, req.params as AcpPermissionRequest);
      asks.push(ask);
      return handler(req.params as AcpPermissionRequest);
    });
    await run.client.initialize();
    const { sessionId } = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    tr.beginPrompt();
    const result = await run.client.prompt(sessionId, [{ type: 'text', text: 'make a file then cat it' }]);
    return { run, tr, asks, result };
  }

  it('draws a file write as a Write card with its diff, and a command as a Bash card, after Allow', async () => {
    const { run, tr, asks, result } = await runS2((p) => ({ outcome: permissionOutcome(p.options, 'allow') }));
    const events = [...updatesOf(run).flatMap((u) => tr.update(u).events), ...tr.endPrompt(result).events];
    // The permission ask announced the Bash card; replaying the same call from the stream adds nothing twice.
    const uses = events.filter((e) => e.type === 'tool-use');
    expect(uses.map((e) => (e.data as { toolName: string }).toolName).sort()).toEqual(['Write']);
    expect(asks[0].events.map((e) => e.type)).toEqual(['tool-use']);
    const write = events.find((e) => e.type === 'tool-result' && (e.data as { toolName?: string }).toolName === 'Write')!;
    expect(write.data).toMatchObject({ isError: false, structuredPatch: [{ newLines: 1, lines: ['+hi'] }] });
    const bash = events.find((e) => e.type === 'tool-result' && (e.data as { toolResult: string }).toolResult.includes('Command exited with code 0'))!;
    expect(bash.data).toMatchObject({ isError: false, toolResult: expect.stringContaining('hi') });
    // On the wire the agent got agy's own allow_once option id back.
    expect(run.sent().find((m) => m.result)!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
  });

  it('answers a Deny with agy\'s own reject option and a cancel with cancelled', async () => {
    const { run } = await runS2((p) => ({ outcome: permissionOutcome(p.options, 'deny') }));
    expect(run.sent().find((m) => m.result)!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    const options = [{ optionId: 'a', name: 'A', kind: 'allow_once' }];
    expect(permissionOutcome(options, 'deny')).toBeNull(); // never invent an option agy did not offer
    expect(permissionOutcome(options, 'cancel')).toEqual({ outcome: 'cancelled' });
  });

  it('answers a permission ask with cancelled when nothing has decided', async () => {
    const run = fake('s2');
    await run.client.initialize();
    const { sessionId } = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    await run.client.prompt(sessionId, [{ type: 'text', text: 'go' }]);
    expect(run.sent().find((m) => m.result)!.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('shows agy\'s options verbatim on the ask', async () => {
    const { asks } = await runS2((p) => ({ outcome: permissionOutcome(p.options, 'allow') }));
    const permission = asks[0].side.find((s) => s.kind === 'permission');
    expect(permission).toMatchObject({ ask: { requestId: expect.stringMatching(/^agy:.+:1$/), toolName: 'Bash', toolInput: { command: 'cat hello.txt' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
  });

  it('passes a handler\'s own protocol error back to the agent', async () => {
    const run = fake('s2', {}, {});
    run.client.setRequestHandler(() => { throw new AcpRpcError(-32601, 'nope'); });
    await run.client.initialize();
    const { sessionId } = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    await run.client.prompt(sessionId, [{ type: 'text', text: 'go' }]);
    expect(run.sent().find((m) => m.error)!.error).toMatchObject({ code: -32601 });
  });
});

describe('AgyAcpClient messages while a turn runs', () => {
  it('lets a second prompt steer the running turn; only the last prompt ends the turn', async () => {
    const run = fake('s3');
    const tr = translatorFor();
    run.client.setRequestHandler((req) => ({ outcome: permissionOutcome((req.params as AcpPermissionRequest).options, 'allow') }));
    await run.client.initialize();
    const { sessionId } = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    tr.beginPrompt();
    const first = run.client.prompt(sessionId, [{ type: 'text', text: 'Run the shell command: sleep 12 && echo first-done' }]);
    // The recording sends the steering message once the command has started (its in_progress update).
    await waitForUpdate(run, (u) => u.update.sessionUpdate === 'tool_call_update' && (u.update as { status?: string }).status === 'in_progress');
    tr.beginPrompt();
    const second = run.client.prompt(sessionId, [{ type: 'text', text: 'Also, when you reply, add the word SECOND at the end.' }]);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.stopReason).toBe('end_turn');
    expect(r2.stopReason).toBe('end_turn');
    expect(tr.endPrompt(r1).events).toEqual([]); // the first request's answer does not end the turn
    const last = tr.endPrompt(r2).events;
    expect(last.map((e) => e.type)).toEqual(['turn-complete']);
    const texts = updatesOf(run).flatMap((u) => tr.update(u).events).filter((e) => e.type === 'assistant-text').map((e) => (e.data as { text: string }).text);
    expect(texts.join('')).toContain('FIRST SECOND');
  });

  it('cancel ends the turn as an interruption, closes the unfinished tool and the next prompt works', async () => {
    const run = fake('s3');
    const tr = translatorFor();
    run.client.setRequestHandler((req) => ({ outcome: permissionOutcome((req.params as AcpPermissionRequest).options, 'allow') }));
    await run.client.initialize();
    const { sessionId } = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    tr.beginPrompt();
    const first = run.client.prompt(sessionId, [{ type: 'text', text: 'sleep 12' }]);
    await waitForUpdate(run, (u) => u.update.sessionUpdate === 'tool_call_update' && (u.update as { status?: string }).status === 'in_progress');
    tr.beginPrompt();
    const second = run.client.prompt(sessionId, [{ type: 'text', text: 'and SECOND' }]);
    tr.endPrompt(await first); tr.endPrompt(await second);
    // Third prompt starts the long command; cancel it once its tool is running.
    const seen = updatesOf(run).length;
    tr.beginPrompt();
    const third = run.client.prompt(sessionId, [{ type: 'text', text: 'Run the shell command: sleep 30' }]);
    await waitForUpdate(run, (u, i) => i >= seen && u.update.sessionUpdate === 'tool_call_update' && (u.update as { status?: string }).status === 'in_progress');
    expect(run.client.cancel(sessionId)).toBe(true);
    const cancelled = await third;
    expect(cancelled.stopReason).toBe('cancelled');
    const events = [...updatesOf(run).slice(seen).flatMap((u) => tr.update(u).events), ...tr.endPrompt(cancelled).events];
    expect(events.map((e) => e.type)).toContain('user-interrupt');
    expect(events.map((e) => e.type)).not.toContain('turn-complete');
    expect(run.sent().some((m) => m.method === 'session/cancel' && m.id === undefined)).toBe(true); // a notification, not a request
    // The same process takes the next prompt.
    tr.beginPrompt();
    const next = await run.client.prompt(sessionId, [{ type: 'text', text: 'Reply with exactly: alive' }]);
    expect(next.stopReason).toBe('end_turn');
  });
});

describe('AgyAcpClient resume and load', () => {
  it('lists saved conversations, resumes one with no replay and keeps talking', async () => {
    const run = fake('s4');
    await run.client.initialize();
    const listed = await run.client.list('/work');
    expect(listed.sessions?.map((s) => s.title)).toContain('Execute Shell Command And Reply');
    const resumed = await run.client.resume('c442848d-90ae-4685-9593-35dd8bbdf2d3', '/work');
    expect(resumed.sessionId).toBe('c442848d-90ae-4685-9593-35dd8bbdf2d3');
    const result = await run.client.prompt(resumed.sessionId, [{ type: 'text', text: 'What was the first command?' }]);
    expect(result.stopReason).toBe('end_turn');
    expect(run.sent().find((m) => m.method === 'session/resume')!.params).toMatchObject({ sessionId: 'c442848d-90ae-4685-9593-35dd8bbdf2d3', cwd: '/work' });
  });

  it('load replays the whole conversation as notifications before its answer', async () => {
    const run = fake('s4b');
    const tr = translatorFor();
    await run.client.initialize();
    const loaded = await run.client.load('c442848d-90ae-4685-9593-35dd8bbdf2d3', '/work');
    expect(loaded.sessionId).toBe('c442848d-90ae-4685-9593-35dd8bbdf2d3');
    const events = updatesOf(run).flatMap((u) => tr.update(u).events);
    expect(events.filter((e) => e.type === 'user-message').map((e) => (e.data as { text: string }).text)).toContain('Reply with exactly: alive');
    expect(events.filter((e) => e.type === 'tool-use').length).toBe(2);
    expect(events.filter((e) => e.type === 'tool-result' && (e.data as { isError: boolean }).isError).length).toBe(1); // the cancelled sleep
  });
});

describe('AgyAcpClient process failure', () => {
  it('rejects the pending turn, reports the exit, and the translator closes the open tools when the process dies mid-turn', async () => {
    // Die right after the first tool_call has been written (the 10th `in` entry of s2).
    const run = fake('s2', { AGY_FAKE_CRASH_AFTER: '10' });
    const tr = translatorFor();
    const exited = new Promise<AgyExit>((resolve) => run.client.once('exit', resolve));
    await run.client.initialize();
    const { sessionId } = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    tr.beginPrompt();
    await expect(run.client.prompt(sessionId, [{ type: 'text', text: 'go' }])).rejects.toMatchObject({ name: 'AgyProcessError', kind: 'exited' });
    const info = await exited;
    expect(info.code).toBe(137);
    const events = [...updatesOf(run).flatMap((u) => tr.update(u).events), ...tr.processExited(info).events];
    expect(events.at(-1)).toMatchObject({ type: 'session-error', data: { text: expect.stringContaining('137') } });
    expect(events.filter((e) => e.type === 'tool-result' && (e.data as { isError: boolean }).isError).length).toBeGreaterThan(0);
    await expect(run.client.prompt(sessionId, [])).rejects.toBeInstanceOf(AgyProcessError); // later calls fail fast, not hang
  });

  it('reports a program that cannot start as a spawn failure without an unhandled error', async () => {
    const client = new AgyAcpClient({ binaryPath: '/definitely/not/agy', cwd: process.cwd() });
    const exited = new Promise<AgyExit>((resolve) => client.once('exit', resolve));
    await expect(client.initialize()).rejects.toMatchObject({ name: 'AgyProcessError' });
    await exited;
    await expect(client.initialize()).rejects.toMatchObject({ kind: 'not-running' });
  });

  it('keeps only the newest stderr within its limit', async () => {
    const run = fake('s1', { AGY_FAKE_STDERR: '5000' }, { stderrLimit: 100 });
    await run.client.initialize();
    // WHY waitFor: stderr and stdout are separate pipes, so the stderr bytes may land after the initialize answer.
    await vi.waitFor(() => expect(run.client.stderrTail.length).toBeGreaterThan(0));
    expect(run.client.stderrTail.length).toBeLessThanOrEqual(100);
  });

  it('shuts down cleanly by closing its pipe, and a second close is harmless', async () => {
    const run = fake('s1');
    await run.client.initialize();
    const exited = new Promise<AgyExit>((resolve) => run.client.once('exit', resolve));
    await run.client.close();
    expect((await exited).code).toBe(0);
    await run.client.close();
    expect(run.client.running).toBe(false);
  });
});

describe('AgyAcpClient handshake timeout', () => {
  // A script that answers nothing: the fake waits for the client's first message forever.
  const silent = (dir: string) => { const f = path.join(dir, 'silent.jsonl'); fs.writeFileSync(f, JSON.stringify({ dir: 'out', msg: { jsonrpc: '2.0', method: 'never-sent' } }) + '\n'); return f; };

  it('rejects a startup call agy never answers, naming what was observed and no cause', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-hs-'));
    const client = new AgyAcpClient({ binaryPath: process.execPath, args: [FAKE_AGY, silent(dir)], cwd: dir, handshakeTimeoutMs: 30_000, closeGraceMs: 50 });
    try {
      const asked = client.initialize();
      const settled = expect(asked).rejects.toMatchObject({ name: 'AgyProcessError', kind: 'timed-out', message: 'agy did not answer initialize in 30 s' });
      await vi.advanceTimersByTimeAsync(30_000);
      await settled;
    } finally {
      vi.useRealTimers();
      await client.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('counts only silence: output from agy (a slow cold start, a long replay) restarts the limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-hs-'));
    const client = new AgyAcpClient({ binaryPath: process.execPath, args: [FAKE_AGY, silent(dir)], cwd: dir, handshakeTimeoutMs: 30_000, closeGraceMs: 50 });
    const heard = () => (client as unknown as { child: { stdout: { emit(event: string, chunk: Buffer): void } } }).child.stdout.emit('data', Buffer.from('{"jsonrpc":"2.0","method":"session/update","params":{}}\n'));
    let outcome = 'pending';
    try {
      client.initialize().then(() => { outcome = 'answered'; }, () => { outcome = 'rejected'; });
      await vi.advanceTimersByTimeAsync(20_000);
      heard();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(outcome).toBe('pending'); // 40 s in, but only 20 s since agy last spoke
      await vi.advanceTimersByTimeAsync(10_001);
      expect(outcome).toBe('rejected'); // 30 s of true silence
    } finally {
      vi.useRealTimers();
      await client.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('never times out a prompt: it stays open until agy answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-hs-'));
    const client = new AgyAcpClient({ binaryPath: process.execPath, args: [FAKE_AGY, silent(dir)], cwd: dir, handshakeTimeoutMs: 1000, closeGraceMs: 50 });
    let outcome = 'pending';
    try {
      client.prompt('S', [{ type: 'text', text: 'hi' }]).then(() => { outcome = 'answered'; }, () => { outcome = 'rejected'; });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(outcome).toBe('pending'); // settle: no answer and no timeout after ten simulated minutes
    } finally {
      vi.useRealTimers();
      await client.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('AgyAcpClient close', () => {
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  async function wedged(env: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-close-'));
    const pidFile = path.join(dir, 'grandchild.pid');
    const client = new AgyAcpClient({ binaryPath: process.execPath, args: [FAKE_AGY, fixturePath('s1')], cwd: dir, env: { AGY_FAKE_GRANDCHILD: pidFile, ...env }, closeGraceMs: 50 });
    await client.initialize(); // the fake wrote its grandchild's pid before it answered anything
    await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')).toBeTruthy());
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
    const child = (client as unknown as { child: { pid: number } }).child.pid;
    return { client, grandchild, child, dir };
  }

  it('kills a wedged agy that ignores its closed pipe, and its tool child with it, and still resolves', async () => {
    const { client, grandchild, child, dir } = await wedged({ AGY_FAKE_IGNORE_STDIN_END: '1' });
    expect(alive(child) && alive(grandchild)).toBe(true);
    await client.close();
    // WHY waitFor: a killed process stays visible as a zombie until its parent (init, for the orphaned grandchild) reaps it.
    await vi.waitFor(() => expect(alive(child) || alive(grandchild)).toBe(false));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('leaves no tool child behind even when agy exits by itself on the closed pipe', async () => {
    const { client, grandchild, dir } = await wedged({});
    await client.close();
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
});

describe('AgyAcpClient sweep after the leader is gone', () => {
  it.skipIf(process.platform === 'win32')('signals the old group only while it still exists (a reused pid must never be hit)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-sweep-'));
    const client = new AgyAcpClient({ binaryPath: process.execPath, args: [FAKE_AGY, fixturePath('s1')], cwd: dir, closeGraceMs: 5000 });
    const pid = (client as unknown as { child: { pid: number } }).child.pid;
    const real = process.kill.bind(process);
    const calls: Array<[number, string | number | undefined]> = [];
    // The group is reported gone (ESRCH on the existence probe): a kill after that could only reach a stranger.
    const spy = vi.spyOn(process, 'kill').mockImplementation(((target: number, signal?: string | number) => {
      calls.push([target, signal]);
      if (target === -pid && signal === 0) { const e = new Error('no such group') as NodeJS.ErrnoException; e.code = 'ESRCH'; throw e; }
      return real(target, signal as never);
    }) as typeof process.kill);
    try {
      await client.initialize();
      await client.close();
      expect(calls).toContainEqual([-pid, 0]);
      expect(calls).not.toContainEqual([-pid, 'SIGKILL']);
    } finally {
      spy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe('AgyAcpClient message kinds it does not know', () => {
  it('ignores unknown notifications, orphan responses and junk lines, and keeps working', async () => {
    const inject = [
      { after: 1, line: JSON.stringify({ jsonrpc: '2.0', method: 'agy/future_thing', params: { x: 1 } }) },
      { after: 1, line: JSON.stringify({ jsonrpc: '2.0', id: 9999, result: {} }) },
      { after: 1, line: 'this is not json' },
      { after: 1, line: JSON.stringify([1, 2]) },
      { after: 1, line: JSON.stringify({ jsonrpc: '2.0' }) },
      { after: 1, line: JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'brand_new_update', data: 1 } } }) },
    ];
    const run = fake('s1', { AGY_FAKE_INJECT: JSON.stringify(inject) });
    const problems: Error[] = [];
    run.client.on('protocol-error', (e: Error) => problems.push(e));
    await run.client.initialize();
    const session = await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    expect(session.sessionId).toBeTruthy();
    expect(problems.length).toBe(2); // the junk line and the array — and nothing else complained
    expect(run.notifications.map((n) => n.method)).toEqual(['agy/future_thing', 'session/update']);
    const side = translatorFor().update(run.notifications[1].params as never).side;
    expect(side).toEqual([{ kind: 'unknown', updateKind: 'brand_new_update' }]);
  });

  it('counts the size limit in bytes: a line of multi-byte characters that is short in characters is still over', async () => {
    // 12,000 characters of 3 bytes each = 36,000 bytes > 30,000, though only 12,000 characters.
    const inject = [{ after: 1, line: JSON.stringify({ jsonrpc: '2.0', method: 'agy/wide', params: { pad: '\u20ac'.repeat(12000) } }) }];
    const run = fake('s1', { AGY_FAKE_INJECT: JSON.stringify(inject) }, { maxLineBytes: 30000 });
    const problems: Error[] = [];
    run.client.on('protocol-error', (e: Error) => problems.push(e));
    await run.client.initialize();
    await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    expect(problems.length).toBeGreaterThan(0);
    expect(run.notifications.some((n) => n.method === 'agy/wide')).toBe(false);
  });

  it('drops a line over the size limit and carries on', async () => {
    const inject = [{ after: 1, line: JSON.stringify({ jsonrpc: '2.0', method: 'agy/big', params: { pad: 'x'.repeat(60000) } }) }];
    const run = fake('s1', { AGY_FAKE_INJECT: JSON.stringify(inject) }, { maxLineBytes: 30000 });
    const problems: Error[] = [];
    run.client.on('protocol-error', (e: Error) => problems.push(e));
    await run.client.initialize();
    await run.client.newSession('/work', 'gemini-4-hydrogen-low');
    expect(problems.length).toBeGreaterThan(0);
    expect(run.notifications.some((n) => n.method === 'agy/big')).toBe(false);
  });
});

/** Resolve once a collected update satisfies `match` — a real wait on the client's own events. */
async function waitForUpdate(run: FakeRun, match: (u: ReturnType<typeof updatesOf>[number], index: number) => boolean): Promise<void> {
  await vi.waitFor(() => { if (!updatesOf(run).some(match)) throw new Error('update not seen yet'); });
}

describe('AgyAcpClient environment', () => {
  /** What the app may have been started with: the person's own settings, plus what must not go further. */
  const own = {
    HOME: '/home/someone', PATH: '/usr/bin', LC_ALL: 'C', HTTPS_PROXY: 'http://proxy:1',
    // The old allow-list dropped these, so git over SSH and Android or Java builds failed inside an Antigravity chat.
    SSH_AUTH_SOCK: '/run/agent', ANDROID_HOME: '/sdk', JAVA_HOME: '/jdk', MY_TOOL_SETTING: 'kept', CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet',
  };
  const inheritedSession = {
    CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_EXECPATH: '/c', CLAUDE_EFFORT: 'high',
    YOUCODED_CC_CONTROL_TOKEN: 'secret-token', YOUCODED_CC_CONTROL_URL: 'http://127.0.0.1:1',
  };
  const appPrivate = {
    CLAUDE_DESKTOP_SESSION_ID: 'other-chat', CLAUDE_DESKTOP_PIPE: '/pipe', CLAUDE_CODE_MESSAGING_TOKEN: 't', CLAUDE_CODE_MESSAGING_SOCKET: '/s',
    YOUCODED_ASKPASS_SOCKET: '/ask', ANTIGRAVITY_CONVERSATION_ID: 'outer', ANTIGRAVITY_CSRF_TOKEN: 'outer',
  };
  const otherSignIn = { GEMINI_API_KEY: 'k', GOOGLE_API_KEY: 'k', GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_GENAI_USE_ENTERPRISE: 'true', GOOGLE_GEMINI_BASE_URL: 'http://x', AGY_ADC_AUTH: '1', CLOUD_CODE_URL: 'http://x' };
  const poisoned = { ...own, ...inheritedSession, ...appPrivate, ...otherSignIn };

  it('passes the whole environment on, minus other sessions, app-private channels and anything that would replace the subscription sign-in', () => {
    expect(buildAgyEnv(poisoned)).toEqual(own);
  });

  it('removes exactly what a Claude Code session has removed, by the same rule', () => {
    expect(withoutInheritedSession({ ...own, ...inheritedSession })).toEqual(own);
    for (const name of Object.keys(inheritedSession)) expect(buildAgyEnv({ [name]: 'x' }), name).toEqual({});
  });

  it('adds what the caller passes, but never another session\'s control token or an API key', () => {
    expect(buildAgyEnv({}, { AGY_EXTRA: '1', YOUCODED_HOOK_OUT: '/out', UNSET: undefined, YOUCODED_CC_CONTROL_TOKEN: 'sneaky', GEMINI_API_KEY: 'sneaky' }))
      .toEqual({ AGY_EXTRA: '1', YOUCODED_HOOK_OUT: '/out' });
  });

  it('matches names without regard to case and keeps their spelling (Windows: Path, SystemRoot)', () => {
    expect(buildAgyEnv({ Path: 'C:\\bin', SystemRoot: 'C:\\Windows', Gemini_Api_Key: 'x', ClaudeCode: '1' })).toEqual({ Path: 'C:\\bin', SystemRoot: 'C:\\Windows' });
  });

  it('removes every identity variable a real Antigravity session gives its own commands', () => {
    // The `misc` recording ran `env` inside a chat. The app started from such a command must not pass that chat's identity to a new one.
    const said = recordedLines('misc').map((l) => (l.msg.params as { update?: { content?: { text?: string } } } | undefined)?.update?.content?.text ?? '').join('');
    const listed = said.match(/\bANTIGRAVITY_[A-Z_]+/g) ?? [];
    expect(new Set(listed).size).toBeGreaterThan(5);
    expect(buildAgyEnv(Object.fromEntries(listed.map((name) => [name, 'x'])))).toEqual({});
  });

  it('does not let a poisoned parent environment reach the running program', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-env-'));
    try {
      const dump = path.join(dir, 'env.json');
      const client = new AgyAcpClient({
        binaryPath: process.execPath, args: [FAKE_AGY, fixturePath('s1')], cwd: dir,
        parentEnv: poisoned, env: { AGY_FAKE_ENV_DUMP: dump }, closeGraceMs: 5000,
      });
      try {
        await client.initialize();
        const seen = JSON.parse(fs.readFileSync(dump, 'utf8')) as Record<string, string>;
        for (const name of Object.keys({ ...inheritedSession, ...appPrivate, ...otherSignIn })) expect(seen, name).not.toHaveProperty(name);
        expect(seen).toMatchObject(own);
      } finally { await client.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
});

describe('AgyAcpClient program resolution', () => {
  it('resolves a bare program name through the injected resolver and uses an absolute path as given', async () => {
    const asked: string[] = [];
    const resolveCommand = (c: string) => { asked.push(c); return process.execPath; };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-res-'));
    try {
      const viaResolver = new AgyAcpClient({ binaryPath: 'agy-shim', args: [FAKE_AGY, fixturePath('s1')], cwd: dir, resolveCommand, closeGraceMs: 5000 });
      try { expect((await viaResolver.initialize()).agentInfo?.name).toBe('Antigravity ACP Server'); } finally { await viaResolver.close(); }
      const absolute = new AgyAcpClient({ binaryPath: process.execPath, args: [FAKE_AGY, fixturePath('s1')], cwd: dir, resolveCommand, closeGraceMs: 5000 });
      try { await absolute.initialize(); } finally { await absolute.close(); }
      expect(asked).toEqual(['agy-shim']);
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
});

describe('AgyAcpClient newSession when the model cannot be set', () => {
  it('closes the session it just created and reports the model error, so nothing is orphaned', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-orphan-'));
    try {
      const script = path.join(dir, 'fake.mjs');
      const log = path.join(dir, 'sent.jsonl');
      // A minimal agent: session/new works, set_model fails, close is acknowledged. Every line it gets is logged.
      fs.writeFileSync(script, `import fs from 'node:fs';
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { buf += c; for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) {
  const line = buf.slice(0, i); buf = buf.slice(i + 1); fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
  const m = JSON.parse(line);
  const reply = (r) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...r }) + '\\n');
  if (m.method === 'session/new') reply({ result: { sessionId: 'orphan-1' } });
  else if (m.method === 'session/set_model') reply({ error: { code: -32602, message: 'unknown model' } });
  else if (m.method === 'session/close') reply({ result: {} });
} });
process.stdin.on('end', () => process.exit(0));
`);
      const client = new AgyAcpClient({ binaryPath: process.execPath, args: [script], cwd: dir, closeGraceMs: 5000 });
      try {
        await expect(client.newSession('/work', 'no-such-model')).rejects.toMatchObject({ name: 'AcpRpcError', code: -32602 });
        const sent = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        expect(sent.map((m) => m.method)).toEqual(['session/new', 'session/set_model', 'session/close']);
        expect(sent[2].params).toEqual({ sessionId: 'orphan-1' });
      } finally { await client.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
});
