import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyHost, type AgyHostOptions, type AgyHostState, type AgyPermissionAsk, type AgySideUpdate } from '../src/main/agy/host';
import type { TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY, fixturePath } from './helpers/agy-acp-harness';

// AgyHost over the fake agy (recorded real traffic, or tiny hand-built scripts for failure paths). Every wait is on
// an event or vi.waitFor — never a sleep.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-host-'));
let fixtureCount = 0;
const hosts: AgyHost[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((h) => h.destroy())); });
// WHY retries: a late write from a just-killed child can raise ENOTEMPTY into a passing test (test-suite-hygiene).
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

type Step = { dir: 'in' | 'out'; msg: Record<string, unknown> };
const out = (method: string, id?: number): Step => ({ dir: 'out', msg: { jsonrpc: '2.0', method, ...(id !== undefined ? { id } : {}) } });
const res = (id: number, result: unknown = {}): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
const fail = (id: number, code: number, message: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, error: { code, message } } });
const update = (sessionUpdate: string, content: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate, content: { type: 'text', text: content } } } } });
const chunk = (text: string) => update('agent_message_chunk', text);
const replay = (text: string) => update('user_message_chunk', text);

/** A hand-built script for the fake. Client request ids count from 1 in the order the client sends them. */
function script(...steps: Step[]): string {
  const file = path.join(tmp, `script-${fixtureCount++}.jsonl`);
  fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  return file;
}

interface Spawn { fixture: string; env?: Record<string, string> }
interface Rig {
  host: AgyHost;
  events: TranscriptEvent[];
  sides: AgySideUpdate[];
  asks: AgyPermissionAsk[];
  states: AgyHostState[];
  clients: AgyAcpClient[];
  /** Lines the client of spawn `n` wrote, parsed (what really crossed the pipe). */
  sent(n?: number): Array<Record<string, any>>;
}

/** Each spawn the host makes gets the next entry of `spawns` (the last one repeats). */
function rig(spawns: Spawn[], over: Partial<AgyHostOptions> = {}, sessionId = 'yc-1'): Rig {
  const events: TranscriptEvent[] = []; const sides: AgySideUpdate[] = []; const asks: AgyPermissionAsk[] = []; const states: AgyHostState[] = [];
  const clients: AgyAcpClient[] = []; const logs: string[] = [];
  const host = new AgyHost({
    sessionId, cwd: tmp,
    clientFactory: (options) => {
      const spawn = spawns[Math.min(clients.length, spawns.length - 1)];
      const log = path.join(tmp, `sent-${fixtureCount++}.jsonl`);
      fs.writeFileSync(log, '');
      logs.push(log);
      const client = new AgyAcpClient({ ...options, binaryPath: process.execPath, args: [FAKE_AGY, spawn.fixture], env: { AGY_FAKE_LOG: log, ...spawn.env }, closeGraceMs: 5000 });
      clients.push(client);
      return client;
    },
    onTranscriptEvent: (e) => events.push(e), onSideUpdate: (u) => sides.push(u), onPermissionRequest: (a) => asks.push(a), onStateChange: (s) => states.push(s),
    ...over,
  });
  hosts.push(host);
  return { host, events, sides, asks, states, clients, sent: (n = 0) => fs.readFileSync(logs[n], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

const types = (r: Rig) => r.events.map((e) => e.type);
const MODEL = 'gemini-4-hydrogen-low';
const S1 = { fixture: fixturePath('s1') };
/** Has the process with this pid ended? (signal 0 only probes) */
function pidGone(pid: number): boolean { try { process.kill(pid, 0); return false; } catch { return true; } }
const pidOf = (client: AgyAcpClient): number => (client as unknown as { child: { pid: number } }).child.pid;

describe('AgyHost start and a streamed turn', () => {
  it('starts idle, streams a reply as transcript events and completes the turn', async () => {
    const r = rig([S1], { modelId: MODEL });
    await r.host.start();
    expect(r.host.currentState).toBe('idle');
    expect(r.host.agySessionId).toBe('d440a9b2-8fc0-413f-bea5-73af05266cf1');
    expect(r.sent().map((m) => m.method)).toEqual(['initialize', 'session/new', 'session/set_model']);
    const result = await r.host.send('hello');
    expect(result).toEqual({ status: 'delivered', steered: false });
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(types(r)[0]).toBe('user-message');
    expect(types(r)).toEqual(expect.arrayContaining(['user-message', 'assistant-text', 'turn-complete']));
    expect(r.events.every((e) => e.sessionId === 'yc-1')).toBe(true);
    expect(r.states).toEqual(['idle', 'running', 'idle']) // the initial 'starting' is the constructor state, not a change;
  });

  it('routes the title and usage to the side callback, not the timeline', async () => {
    const r = rig([S1], { modelId: MODEL }); // the recording gates on set_model
    await r.host.start();
    await r.host.send('hello');
    await vi.waitFor(() => expect(r.sides.map((s) => s.kind)).toContain('title'));
    expect(r.sides.map((s) => s.kind)).toEqual(expect.arrayContaining(['usage', 'commands', 'title']));
  });

  it('refuses to send before it has started, without writing anything', async () => {
    const r = rig([S1]);
    expect(await r.host.send('too early')).toMatchObject({ status: 'not-sent' });
    expect(r.clients).toHaveLength(0);
  });

  it('rejects start with what happened when the program cannot start, and leaves the host dead', async () => {
    const r = rig([S1], { clientFactory: (o) => new AgyAcpClient({ ...o, binaryPath: path.join(tmp, 'no-such-agy') }) });
    await expect(r.host.start()).rejects.toThrow(/could not be started/);
    expect(r.host.currentState).toBe('dead');
  });
});

describe('AgyHost tool calls and permissions', () => {
  const S2 = { fixture: fixturePath('s2') };
  async function untilAsk(r: Rig): Promise<AgyPermissionAsk> {
    await r.host.start();
    await r.host.send('make a file then cat it');
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    return r.asks[0];
  }

  it('shows an Allow as the agent\'s own option, then draws the file write with its diff', async () => {
    const r = rig([S2], { modelId: MODEL });
    const ask = await untilAsk(r);
    expect(ask).toMatchObject({ requestId: 'agy-1', toolName: 'Bash', options: [{ optionId: 'allow' }, { optionId: 'deny' }] });
    expect(r.host.respondPermission(ask.requestId, 'allow')).toBe(true);
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(r.sent().find((m) => m.result && m.id === '1')!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    const write = r.events.find((e) => e.type === 'tool-result' && (e.data as { toolName?: string }).toolName === 'Write')!;
    expect(write.data).toMatchObject({ isError: false, structuredPatch: [{ lines: ['+hi'] }] });
  });

  it('answers a Deny with agy\'s reject option', async () => {
    const r = rig([S2], { modelId: MODEL });
    const ask = await untilAsk(r);
    r.host.respondPermission(ask.requestId, 'deny');
    await vi.waitFor(() => expect(r.sent().some((m) => m.result && m.id === '1')).toBe(true));
    expect(r.sent().find((m) => m.result && m.id === '1')!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
  });

  it('turns an option agy never offered into cancelled, and ignores a second answer', async () => {
    const r = rig([S2], { modelId: MODEL });
    const ask = await untilAsk(r);
    expect(r.host.respondPermission(ask.requestId, 'allow-forever')).toBe(true);
    expect(r.host.respondPermission(ask.requestId, 'allow')).toBe(false);
    await vi.waitFor(() => expect(r.sent().some((m) => m.result && m.id === '1')).toBe(true));
    expect(r.sent().find((m) => m.result && m.id === '1')!.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('answers an open ask cancelled when the chat is destroyed', async () => {
    const r = rig([S2], { modelId: MODEL });
    await untilAsk(r);
    await r.host.destroy();
    expect(r.sent().find((m) => m.result && m.id === '1')?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});
