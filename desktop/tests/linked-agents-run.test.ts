// A hand-off to an outside agent (main/acp/linked-run.ts), against a fake agent that speaks the protocol.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LinkedRuns, buildLinkedEnv, type LinkedRunDeps } from '../src/main/acp/linked-run';
import type { AskDecision, AskRequest } from '../src/main/harness/permission-broker';
import type { TranscriptEvent } from '../src/shared/types';
import { isLinkedStopped } from '../src/shared/linked-agents';

const FAKE = path.join(__dirname, 'helpers', 'fake-acp-agent.mjs');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (test: () => boolean) => { await vi.waitFor(() => { if (!test()) throw new Error('not yet'); }, { timeout: 5000, interval: 20 }); };

function rig(mode: string, over: Partial<LinkedRunDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-linked-'));
  dirs.push(dir);
  const logFile = path.join(dir, 'agent.log');
  const log = (): any[] => { try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const events: TranscriptEvent[] = [];
  const asks: AskRequest[] = [];
  const cancelled: string[] = [];
  const deps: LinkedRunDeps = {
    ask: async (req) => { asks.push(req); return { behavior: 'allow' }; },
    cancelAsks: (id) => { cancelled.push(id); },
    emit: (e) => { events.push(e); },
    permissionMode: () => 'full-auto',
    resolve: async () => process.execPath,
    env: () => ({ PATH: process.env.PATH, KEEP_ME: '1', YOUCODED_SECRET: 'no', CLAUDE_CODE_MESSAGING_SOCKET: 'no' }),
    timeouts: { handshakeMs: 5000, cancelMs: 100, closeGraceMs: 100 },
    ...over,
  };
  const runs = new LinkedRuns(deps);
  const controller = new AbortController();
  const start = () => runs.run({
    sessionId: 'chat-1', toolCallId: 'call-1', cwd: dir, prompt: 'check notes', signal: controller.signal,
    agent: { id: 'fake', name: 'Fake', command: 'node', args: [FAKE, `--mode=${mode}`, `--log=${logFile}`] },
  });
  const pid = () => log().find((l) => l.started)?.started as number;
  const received = (method: string) => log().filter((l) => l.received?.method === method).map((l) => l.received);
  return { runs, start, controller, events, asks, cancelled, log, pid, received, dir };
}

describe('a hand-off that finishes', () => {
  it('declares no file or terminal abilities, reports the last answer, and ends the process', async () => {
    const r = rig('ok');
    const result = await r.start();
    expect(result).toEqual({ text: 'All done: check notes' });
    expect(r.received('initialize')[0].params).toMatchObject({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    expect(r.received('session/new')[0].params).toEqual({ cwd: r.dir, mcpServers: [] });
    expect(alive(r.pid())).toBe(false);
  });

  it('shows its steps and words on the launch card only', async () => {
    const r = rig('ok');
    await r.start();
    for (const e of r.events) {
      expect(e.sessionId).toBe('chat-1');
      expect((e.data as any).parentAgentToolUseId).toBe('call-1');
      expect((e.data as any).agentId).toMatch(/^acp:/);
    }
    const use = r.events.find((e) => e.type === 'tool-use')!.data as any;
    expect(use).toMatchObject({ toolName: 'AgentStep', toolInput: { title: 'Read notes.txt', path: '/w/notes.txt' } });
    expect(r.events.find((e) => e.type === 'tool-result')!.data).toMatchObject({ toolUseId: use.toolUseId, toolResult: 'three lines', isError: false });
    expect(r.events.filter((e) => e.type === 'assistant-text').length).toBe(2);
  });

  it('keeps the app’s private variables out of the agent’s environment', async () => {
    const r = rig('ok');
    await r.start();
    const names: string[] = r.log()[0].envNames;
    expect(names).toContain('KEEP_ME');
    expect(names).not.toContain('YOUCODED_SECRET');
    expect(names).not.toContain('CLAUDE_CODE_MESSAGING_SOCKET');
    expect(buildLinkedEnv({ LLAMA_API_KEY: 'k', ANTIGRAVITY_X: '1', ELECTRON_RUN_AS_NODE: '1', HOME: '/h' })).toEqual({ HOME: '/h' });
  });

  it.skipIf(process.platform === 'win32')('takes the agent’s own child processes with it', async () => {
    const r = rig('child');
    await r.start();
    const child = r.log().find((l) => l.child)!.child as number;
    await until(() => !alive(child));
  });
});

describe('the agent asking to do something', () => {
  const run = async (mode: string, decision: AskDecision) => {
    const asks: AskRequest[] = [];
    const r = rig(mode, { ask: async (req) => { asks.push(req); return decision; } });
    const result = await r.start();
    return { r, asks, result, answer: r.log().find((l) => l.answer)!.answer };
  };

  it('puts the whole step to the person, under the launch card', async () => {
    const { asks } = await run('permission', { behavior: 'allow' });
    expect(asks[0]).toMatchObject({
      sessionId: 'chat-1', toolName: 'AgentStep', permissionMode: 'full-auto', denyListed: false,
      toolInput: { title: 'Remove the build folder', command: 'rm -rf build' },
      specialist: { title: 'Fake', agentType: 'fake', parentToolCallId: 'call-1' },
    });
    expect(asks[0].raisedBy).toBe(asks[0].specialist!.childId);
    expect(String(asks[0].toolInput.details)).toContain('/w');
  });

  it('keeps the change on the card when the question adds only other fields', async () => {
    const { asks } = await run('permission-diff', { behavior: 'allow' });
    const details = String(asks[0].toolInput.details);
    expect(details).toContain('replaced');
    expect(details).toContain('tidy up');
  });

  it('never drops a field it already showed when a later question carries fewer or other ones', async () => {
    const { asks } = await run('permission-raw', { behavior: 'allow' });
    expect(String(asks[0].toolInput.details)).toContain('replaced');
    expect(String(asks[1].toolInput.details)).toContain('replaced');
    expect(String(asks[1].toolInput.details)).toContain('tidy up');
  });

  it('counts what a very large change hides, and still shows the other fields', async () => {
    const { asks } = await run('permission-huge', { behavior: 'allow' });
    const details = String(asks[0].toolInput.details);
    expect(Number(/(\d+) more characters not shown/.exec(details)?.[1])).toBeGreaterThan(79_000);
    expect(details).toContain('tidy up');
  });

  it('allows one step only, even when the person’s Yes could be stretched to "always"', async () => {
    expect((await run('permission', { behavior: 'allow', always: true })).answer).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    expect((await run('permission-no-once', { behavior: 'allow' })).answer).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('passes a No and a dismissal on', async () => {
    expect((await run('permission', { behavior: 'deny' })).answer).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
    expect((await run('permission', { behavior: 'canceled' })).answer).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});

describe('the crash backstop', () => {
  it.skipIf(process.platform === 'win32')('notes the agent’s process group for the hand-off and clears it at the end', async () => {
    const seen: string[] = [];
    const r = rig('ok', { groups: { record: async (pid) => { seen.push(`record ${pid}`); }, remove: async (pid) => { seen.push(`remove ${pid}`); } } });
    await r.start();
    expect(seen).toEqual([expect.stringMatching(/^record \d+$/), seen[0]?.replace('record', 'remove')]);
  });
});

describe('a hand-off that fails', () => {
  it('says it is not signed in, with the agent’s own words', async () => {
    const r = rig('auth');
    expect(await r.start()).toEqual({ isError: true, text: 'Fake is not signed in.\nIt said: Authentication required' });
  });

  it('shows what a crashed agent printed, and what it had said', async () => {
    const r = rig('crash');
    const result = await r.start();
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Fake stopped unexpectedly.\nIt said: boom: lost the connection');
    expect(result.text).toContain('Starting.');
  });

  it('names a program that is not there', async () => {
    const r = rig('ok', { resolve: async () => null });
    expect((await r.start()).text).toBe('Fake could not be started. “node” was not found on this computer.');
  });

  it('gives up on a silent agent', async () => {
    const r = rig('hang', { timeouts: { idleMs: 200, cancelMs: 100, closeGraceMs: 100 } });
    const result = await r.start();
    expect(result.text).toContain('Fake sent nothing for 1 seconds, so it was stopped.');
    expect(alive(r.pid())).toBe(false);
  });
});

describe('stopping', () => {
  it('Stop cancels the turn, keeps what it said, and ends the process', async () => {
    const r = rig('hang');
    const running = r.start();
    await until(() => r.events.some((e) => e.type === 'assistant-text'));
    r.controller.abort();
    const result = await running;
    expect(result.isError).toBe(true);
    expect(isLinkedStopped(result.text)).toBe(true);
    expect(result.text).toContain('Looking...');
    expect(r.received('session/cancel')).toHaveLength(1);
    expect(alive(r.pid())).toBe(false);
  });

  it('closing the chat or quitting kills an agent that ignores everything, by its pid', async () => {
    const r = rig('deaf');
    const running = r.start();
    await until(() => r.events.some((e) => e.type === 'assistant-text'));
    const pid = r.pid();
    expect(alive(pid)).toBe(true);
    await r.runs.stop('another-chat');
    expect(alive(pid)).toBe(true);
    await r.runs.stop();
    expect(alive(pid)).toBe(false);
    await running;
  });

  it('takes back a question that is still open', async () => {
    let release!: (d: AskDecision) => void;
    let asked = false;
    const r = rig('permission', {
      ask: () => { asked = true; return new Promise<AskDecision>((resolve) => { release = resolve; }); },
      cancelAsks: () => release?.({ behavior: 'canceled' }),
    });
    const running = r.start();
    await until(() => asked);
    r.controller.abort();
    expect(isLinkedStopped((await running).text)).toBe(true);
    expect(alive(r.pid())).toBe(false);
  });
});
