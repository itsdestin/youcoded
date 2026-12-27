import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyProcessError } from '../src/main/agy/acp-types';
import { AgyHost, type AgyHostOptions, type AgyHostState, type AgyPermissionAsk, type AgyChatUpdate } from '../src/main/agy/host';
import type { TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY, fixturePath } from './helpers/agy-acp-harness';

// AgyHost over the fake agy (recorded real traffic, or tiny hand-built scripts for failure paths). Every wait is on
// an event or vi.waitFor — never a sleep.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-host-'));
let fixtureCount = 0;
const hosts: AgyHost[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((h) => h.destroy())); vi.restoreAllMocks(); });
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
  sides: AgyChatUpdate[];
  asks: AgyPermissionAsk[];
  states: AgyHostState[];
  clients: AgyAcpClient[];
  /** Lines the client of spawn `n` wrote, parsed (what really crossed the pipe). */
  sent(n?: number): Array<Record<string, any>>;
}

/** Each spawn the host makes gets the next entry of `spawns` (the last one repeats). */
function rig(spawns: Spawn[], over: Partial<AgyHostOptions> = {}, sessionId = 'yc-1'): Rig {
  const events: TranscriptEvent[] = []; const sides: AgyChatUpdate[] = []; const asks: AgyPermissionAsk[] = []; const states: AgyHostState[] = [];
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
    expect(r.sent().map((m) => m.method)).toEqual(['initialize', 'session/new', 'session/set_config_option']);
    const result = await r.host.send('hello');
    expect(result).toEqual({ status: 'delivered', steered: false });
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    expect(types(r)[0]).toBe('user-message');
    expect(types(r)).toEqual(expect.arrayContaining(['user-message', 'assistant-text', 'turn-complete']));
    expect(r.events.every((e) => e.sessionId === 'yc-1')).toBe(true);
    expect(r.states).toEqual(['idle', 'running', 'idle']) // the initial 'starting' is the constructor state, not a change;
  });

  it('the message\'s line names the files attached to it and the send that typed it, so they open again later and on other devices', async () => {
    const r = rig([S1], { modelId: MODEL });
    await r.host.start();
    await r.host.send('hello', [], ['/tmp/up/shot.png'], 'send-1');
    await vi.waitFor(() => expect(types(r)).toContain('user-message'));
    expect(r.events.find((e) => e.type === 'user-message')!.data).toEqual({ text: 'hello', sendId: 'send-1', attachments: ['/tmp/up/shot.png'] });
  });

  it('a note for one message goes to agy beside it and is never shown as typed', async () => {
    const r = rig([S1], { modelId: MODEL });
    await r.host.start();
    r.host.noteForNextMessage('This chat has moved to Laptop.');
    await r.host.send('hello');
    await vi.waitFor(() => expect(types(r)).toContain('turn-complete'));
    const prompt = r.sent().find((m) => m.method === 'session/prompt')!;
    expect(prompt.params.prompt).toEqual([{ type: 'text', text: 'This chat has moved to Laptop.' }, { type: 'text', text: 'hello' }]);
    expect(r.events.find((e) => e.type === 'user-message')!.data).toMatchObject({ text: 'hello' });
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
    expect(ask).toMatchObject({ requestId: expect.stringMatching(/^agy-/), toolName: 'Bash', options: [{ optionId: 'allow' }, { optionId: 'deny' }] });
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

describe('AgyHost stop with a card open', () => {
  it('answers the open ask cancelled when the turn is stopped (agy must not be left waiting on a card)', async () => {
    const r = rig([{ fixture: fixturePath('s2') }], { modelId: MODEL });
    await r.host.start();
    await r.host.send('make a file then cat it');
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    expect(r.host.stop()).toBe(true);
    await vi.waitFor(() => expect(r.sent().some((m) => m.result && m.id === '1')).toBe(true));
    expect(r.sent().find((m) => m.result && m.id === '1')!.result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(r.host.respondPermission(r.asks[0].requestId, 'allow')).toBe(false); // already closed
  });

  it('still delivers the cancelled answer when the chat is destroyed in the same tick as the stop', async () => {
    const r = rig([{ fixture: fixturePath('s2') }], { modelId: MODEL });
    await r.host.start();
    await r.host.send('make a file then cat it');
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    r.host.stop();
    await r.host.destroy(); // no await between: destroy's own cancelAsks sees an empty map
    expect(r.sent().find((m) => m.result && m.id === '1')?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});

describe('AgyHost steering', () => {
  const ask = (id: string) => ({ dir: 'in', msg: { jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 'S',
    toolCall: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', kind: 'execute', title: 't', rawInput: { CommandLine: 'sleep 40' } },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } } }) as Step;
  const toolDone = { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', kind: 'execute', status: 'completed' } } } } as Step;
  const begin = [out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3)];

  it('a steer agy rejects (a card is waiting) is not-sent, leaves the running tool intact and the turn finishing normally', async () => {
    const rejected = script(...begin, ask('1'), out('session/prompt', 4),
      fail(4, -32603, 'cannot accept input while waiting for a permission or question answer'),
      { dir: 'out', msg: { jsonrpc: '2.0', id: '1' } }, toolDone, res(3, { stopReason: 'end_turn' }));
    const r = rig([{ fixture: rejected }]);
    await r.host.start();
    await r.host.send('run it');
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    const steer = await r.host.send('also this');
    expect(steer).toMatchObject({ status: 'not-sent', reason: expect.stringContaining('waiting for a permission') });
    expect(r.host.currentState).toBe('running'); // the turn goes on
    expect(r.events.filter((e) => e.type === 'session-error')).toEqual([]);
    expect(r.events.filter((e) => e.type === 'tool-result')).toEqual([]); // the running tool was NOT closed as unfinished
    r.host.respondPermission(r.asks[0].requestId, 'allow');
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'turn-complete')).toHaveLength(1));
    const result = r.events.find((e) => e.type === 'tool-result')!;
    expect(result.data).toMatchObject({ isError: false });
    expect(r.events.filter((e) => e.type === 'session-error')).toEqual([]);
  });

  // A message sent mid-reply sits after that reply, where agy's own record puts it, so the chat reads the
  // same live and reopened.
  const lines = (r: Rig) => r.events.filter((e) => e.type === 'user-message' || e.type === 'assistant-text')
    .map((e) => e.type === 'user-message' ? `you:${(e.data as { text: string }).text}` : `reply:${(e.data as { partId?: string }).partId}`)
    .filter((l, i, all) => l !== all[i - 1]); // one row per run of the same part

  it('a message sent while a reply streams lands after that reply, before the answer to it (real recording s9-text)', async () => {
    // WHY a clock that moves on every read: the held line must never be stamped later than the answer it is placed before.
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1));
    const r = rig([{ fixture: fixturePath('s9-text') }], { modelId: MODEL });
    await r.host.start();
    await r.host.send('List 40 facts about octopuses');
    // The recording takes the steer after its sixth chunk of the list.
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'assistant-text')).toHaveLength(6));
    expect(await r.host.send('When done, say PINEAPPLE')).toEqual({ status: 'delivered', steered: true });
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'turn-complete')).toHaveLength(1));
    expect(lines(r)).toEqual(['you:List 40 facts about octopuses', 'reply:step-1', 'you:When done, say PINEAPPLE', 'reply:step-3']);
    // The line is stamped when it is placed, so every reader that sorts by time agrees with the order on disk.
    const stamps = r.events.map((e) => e.timestamp);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
  });

  it('a message sent while a command runs (nothing streaming) goes in at once, after the command card (real recording s9-tool)', async () => {
    const r = rig([{ fixture: fixturePath('s9-tool') }], { modelId: MODEL });
    await r.host.start();
    await r.host.send('Run sleep 14 && echo first-done');
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    r.host.respondPermission(r.asks[0].requestId, 'allow');
    await vi.waitFor(() => expect(r.host.currentState).toBe('running'));
    expect(await r.host.send('Then say PINEAPPLE')).toEqual({ status: 'delivered', steered: true });
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'turn-complete')).toHaveLength(1));
    const order = r.events.filter((e) => e.type === 'user-message' || e.type === 'tool-use' || e.type === 'assistant-text').map((e) => e.type);
    expect(order.slice(0, 3)).toEqual(['user-message', 'tool-use', 'user-message']);
  });

  it('a held message agy then refuses is never placed, and is reported taken back', async () => {
    const step = (id: string, text: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } } } } });
    const refused = script(...begin, step('m1', 'one'), out('session/prompt', 4), fail(4, -32603, 'nope'), step('m1', ' two'), step('m2', 'next'), res(3, { stopReason: 'end_turn' }));
    const undelivered: Array<{ uuid: string; text: string }> = [];
    const r = rig([{ fixture: refused }], { onUndelivered: (info) => undelivered.push(info) });
    await r.host.start();
    await r.host.send('first');
    await vi.waitFor(() => expect(r.events.some((e) => e.type === 'assistant-text')).toBe(true));
    expect(await r.host.send('steer')).toMatchObject({ status: 'not-sent' });
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'turn-complete')).toHaveLength(1));
    expect(undelivered).toEqual([{ uuid: expect.any(String), text: 'steer' }]);
    // WHY minus the retracted line: when agy's refusal is read in the same batch as the reply's end, the line may be placed first and then taken
    // back (onUndelivered, as for any refused message); either way the chat ends without it.
    r.events.splice(0, r.events.length, ...r.events.filter((e) => e.uuid !== undelivered[0].uuid));
    expect(lines(r)).toEqual(['you:first', 'reply:m1', 'reply:m2']);
  });

  it('a held message is placed before the turn ends when the reply it waited for is the last thing said', async () => {
    const step = (id: string, text: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } } } } });
    const steered = script(...begin, step('m1', 'one'), out('session/prompt', 4), res(3, { stopReason: 'end_turn' }), step('m1', ' two'), res(4, { stopReason: 'end_turn' }));
    const r = rig([{ fixture: steered }]);
    await r.host.start();
    await r.host.send('first');
    await vi.waitFor(() => expect(r.events.some((e) => e.type === 'assistant-text')).toBe(true));
    await r.host.send('steer');
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'turn-complete')).toHaveLength(1));
    expect(r.events.map((e) => e.type).slice(-2)).toEqual(['user-message', 'turn-complete']);
    expect(lines(r)).toEqual(['you:first', 'reply:m1', 'you:steer']);
  });

  it('closing the chat with a message still held keeps it in the record', async () => {
    const step = (id: string, text: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text } } } } });
    const r = rig([{ fixture: script(...begin, step('m1', 'one'), out('session/prompt', 4)) }]);
    await r.host.start();
    await r.host.send('first');
    await vi.waitFor(() => expect(r.events.some((e) => e.type === 'assistant-text')).toBe(true));
    void r.host.send('steer');
    await vi.waitFor(() => expect(r.sent().filter((m) => m.method === 'session/prompt')).toHaveLength(2));
    await r.host.destroy();
    expect(lines(r)).toEqual(['you:first', 'reply:m1', 'you:steer']);
  });

  it('a message agy refuses is taken back: the host says which line to retract', async () => {
    const refused = script(...begin, fail(3, -32603, 'nope'));
    const undelivered: Array<{ uuid: string; text: string }> = [];
    const r = rig([{ fixture: refused }], { onUndelivered: (info) => undelivered.push(info) });
    await r.host.start();
    expect(await r.host.send('hello')).toMatchObject({ status: 'not-sent', refused: true });
    const line = r.events.find((e) => e.type === 'user-message')!;
    expect(undelivered).toEqual([{ uuid: line.uuid, text: 'hello' }]);
  });
});

describe('AgyHost a message that was never written', () => {
  it('is taken back and reported not-sent when the process was already gone at write time', async () => {
    const quiet = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }));
    const undelivered: Array<{ uuid: string; text: string }> = [];
    const r = rig([{ fixture: quiet }], {
      onUndelivered: (info) => undelivered.push(info),
      clientFactory: (options) => {
        const client = new AgyAcpClient({ ...options, binaryPath: process.execPath, args: [FAKE_AGY, quiet], closeGraceMs: 5000 });
        // WHY patched: the request() guard that raises 'not-running' sits between the host's own running check and the write.
        client.prompt = () => Promise.reject(new AgyProcessError('agy ACP process is not running', 'not-running'));
        return client;
      },
    });
    await r.host.start();
    const gone = await r.host.send('hello');
    expect(gone).toMatchObject({ status: 'not-sent' });
    expect(gone).not.toHaveProperty('refused');
    const line = r.events.find((e) => e.type === 'user-message')!;
    expect(undelivered).toEqual([{ uuid: line.uuid, text: 'hello' }]);
  });
});

describe('AgyHost mid-turn messages and stop', () => {
  const S3 = { fixture: fixturePath('s3') };
  const count = (r: Rig, type: string) => r.events.filter((e) => e.type === type).length;

  it('delivers a message sent mid-turn as a steer, and only the last prompt ends the turn', async () => {
    const r = rig([S3], { modelId: MODEL });
    await r.host.start();
    expect(await r.host.send('Run the shell command: sleep 12 && echo first-done')).toEqual({ status: 'delivered', steered: false });
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    r.host.respondPermission(r.asks[0].requestId, 'allow');
    expect(r.host.currentState).toBe('running');
    expect(await r.host.send('Also, add the word SECOND at the end.')).toEqual({ status: 'delivered', steered: true });
    await vi.waitFor(() => expect(count(r, 'turn-complete')).toBe(1));
    expect(count(r, 'user-message')).toBe(2);
    expect(r.sent().filter((m) => m.method === 'session/prompt')).toHaveLength(2);
    await vi.waitFor(() => expect(r.host.currentState).toBe('idle'));
    const text = r.events.filter((e) => e.type === 'assistant-text').map((e) => (e.data as { text: string }).text).join('');
    expect(text).toContain('SECOND');
  });

  it('stop cancels the running turn as an interruption, closes the unfinished tool, and the next send works', async () => {
    const r = rig([S3], { modelId: MODEL });
    await r.host.start();
    await r.host.send('first');
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    r.host.respondPermission(r.asks[0].requestId, 'allow');
    await r.host.send('steer');
    await vi.waitFor(() => expect(count(r, 'turn-complete')).toBe(1));
    await vi.waitFor(() => expect(r.host.currentState).toBe('idle'));
    expect(r.host.stop()).toBe(false); // nothing running: nothing to cancel
    await r.host.send('run a long command');
    await vi.waitFor(() => expect(r.asks).toHaveLength(2));
    r.host.respondPermission(r.asks[1].requestId, 'allow');
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'tool-use')).toHaveLength(2));
    expect(r.host.stop()).toBe(true);
    await vi.waitFor(() => expect(count(r, 'user-interrupt')).toBe(1));
    expect(r.events.filter((e) => e.type === 'tool-result' && (e.data as { isError?: boolean }).isError).length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(r.host.currentState).toBe('idle'));
    await r.host.send('are you alive');
    await vi.waitFor(() => expect(count(r, 'turn-complete')).toBe(2));
  });
});

describe('AgyHost process failure', () => {
  const resumeThenReply = () => script(out('initialize', 1), res(1), out('session/resume', 2), res(2, { sessionId: 'S' }), out('session/set_model', 3), res(3), out('session/prompt', 4), chunk('back again'), res(4, { stopReason: 'end_turn' }));

  it('reports a crash mid-turn as exactly one session-error and goes dead', async () => {
    // Dies right after the first tool_call has been written (the 10th `in` entry of s2).
    const r = rig([{ fixture: fixturePath('s2'), env: { AGY_FAKE_CRASH_AFTER: '10' } }], { modelId: MODEL });
    await r.host.start();
    await r.host.send('make a file then cat it');
    await vi.waitFor(() => expect(r.host.currentState).toBe('dead'));
    const errors = r.events.filter((e) => e.type === 'session-error');
    expect(errors).toHaveLength(1);
    expect((errors[0].data as { text: string }).text).toMatch(/exit code 137/);
    expect(r.events.some((e) => e.type === 'tool-result' && (e.data as { isError?: boolean }).isError)).toBe(true); // the open card stops spinning
    expect(r.events.some((e) => e.type === 'turn-complete')).toBe(false);
  });

  it('restarts and resumes transparently on the next send after a crash', async () => {
    const r = rig([{ fixture: fixturePath('s2'), env: { AGY_FAKE_CRASH_AFTER: '10' } }, { fixture: resumeThenReply() }], { modelId: MODEL });
    await r.host.start();
    const firstSession = r.host.agySessionId;
    await r.host.send('make a file then cat it');
    await vi.waitFor(() => expect(r.host.currentState).toBe('dead'));
    expect(await r.host.send('try again')).toEqual({ status: 'delivered', steered: false });
    expect(r.clients).toHaveLength(2);
    expect(r.sent(1).find((m) => m.method === 'session/resume')!.params).toMatchObject({ sessionId: firstSession });
    await vi.waitFor(() => expect(r.events.filter((e) => e.type === 'turn-complete')).toHaveLength(1));
    expect(r.events.filter((e) => e.type === 'session-error')).toHaveLength(1); // the new process added none
    expect(r.host.currentState).toBe('idle');
  });

  it('settles a send as not-sent when the restart itself fails', async () => {
    const dead = script(out('initialize', 1), fail(1, -32000, 'nope'));
    const r = rig([{ fixture: fixturePath('s2'), env: { AGY_FAKE_CRASH_AFTER: '10' } }, { fixture: dead }], { modelId: MODEL });
    await r.host.start();
    await r.host.send('make a file then cat it');
    await vi.waitFor(() => expect(r.host.currentState).toBe('dead'));
    expect(await r.host.send('try again')).toMatchObject({ status: 'not-sent', reason: expect.stringContaining('-32000') });
  });
});

describe('AgyHost a lost conversation whose re-seed failed', () => {
  it('re-seeds again on the next send instead of starting an empty conversation', async () => {
    const lost = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32602, 'unknown session'), out('session/load', 3), fail(3, -32602, 'unknown session'));
    const broken = script(out('initialize', 1), res(1), out('session/new', 2), fail(2, -32603, 'boom'));
    const good = script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S2' }), out('session/prompt', 3), chunk('ok'), res(3, { stopReason: 'end_turn' }));
    const r = rig([{ fixture: lost }, { fixture: broken }, { fixture: good }], { reseed: async () => ({ text: 'SAVED CONTEXT', included: 2, omitted: 0 }) });
    expect(await r.host.resume('gone')).toMatchObject({ ok: false, needsReseed: true });
    await expect(r.host.start('SAVED CONTEXT')).rejects.toThrow(/boom/); // the caller's own re-seed attempt fails
    expect(await r.host.send('hello')).toEqual({ status: 'delivered', steered: false });
    const created = r.sent(2).find((m) => m.method === 'session/new')!;
    expect(created.params._meta.antigravity.systemPrompt.append).toBe('SAVED CONTEXT');
    expect(r.host.agySessionId).toBe('S2');
  });
});

describe('AgyHost resume', () => {
  it('resumes a saved conversation with no replay and keeps talking', async () => {
    const own = rig([{ fixture: script(out('initialize', 1), res(1), out('session/resume', 2), res(2, { sessionId: 'S' }), out('session/prompt', 3), chunk('hi'), res(3, { stopReason: 'end_turn' })) }]);
    expect(await own.host.resume('S')).toEqual({ ok: true, via: 'resume' });
    expect(own.host.agySessionId).toBe('S');
    expect(own.host.currentState).toBe('idle');
    await own.host.send('hello again');
    await vi.waitFor(() => expect(types(own)).toContain('turn-complete'));
  });

  it('a new chat whose model agy refuses does not start, and the conversation it opened is closed again', async () => {
    const r = rig([{ fixture: script(out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' }), out('session/set_model', 3), fail(3, -32602, 'unknown model'), out('session/close', 4), res(4)) }], { modelId: MODEL });
    await expect(r.host.start()).rejects.toMatchObject({ code: -32602 });
    expect(r.sent().at(-1)).toMatchObject({ method: 'session/close', params: { sessionId: 'S' } });
  });

  it('tells the person when agy refuses the chosen model on resume, and the chat still opens on agy\'s own model', async () => {
    const own = rig([{ fixture: script(out('initialize', 1), res(1), out('session/resume', 2), res(2, { sessionId: 'S' }), out('session/set_model', 3), fail(3, -32602, 'unknown model')) }], { modelId: MODEL });
    expect(await own.host.resume('S')).toEqual({ ok: true, via: 'resume' });
    expect(own.host.currentState).toBe('idle');
    const errors = own.events.filter((e) => e.type === 'session-error');
    expect(errors).toHaveLength(1);
    expect((errors[0].data as { text: string }).text).toMatch(/could not use the model or effort level you chose.*unknown model.*using its own settings/s);
  });

  it('falls back to session/load and swallows its replay', async () => {
    const file = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32601, 'no resume'), out('session/load', 3), replay('old question'), chunk('old answer'), res(3, { sessionId: 'S' }));
    const r = rig([{ fixture: file }]);
    expect(await r.host.resume('S')).toEqual({ ok: true, via: 'load' });
    expect(r.events).toEqual([]); // the chat already shows its history
    expect(r.host.currentState).toBe('idle');
  });

  it('reports needsReseed, with no process left, when agy has no such conversation', async () => {
    const file = script(out('initialize', 1), res(1), out('session/resume', 2), fail(2, -32602, 'unknown session'), out('session/load', 3), fail(3, -32602, 'unknown session'));
    const r = rig([{ fixture: file }]);
    const result = await r.host.resume('gone');
    expect(result).toMatchObject({ ok: false, needsReseed: true, reason: expect.stringContaining('unknown session') });
    expect(r.host.currentState).toBe('dead');
    expect(r.host.agySessionId).toBeNull();
    await vi.waitFor(() => expect(r.clients[0].running).toBe(false));
  });
});

describe('AgyHost destroy and isolation', () => {
  it('destroy is idempotent, leaves no child process, and refuses later sends', async () => {
    const r = rig([S1], { modelId: MODEL });
    await r.host.start();
    const pid = pidOf(r.clients[0]);
    const [a, b] = [r.host.destroy(), r.host.destroy()];
    expect(a).toBe(b);
    await a;
    await r.host.destroy();
    expect(r.host.currentState).toBe('dead');
    await vi.waitFor(() => expect(pidGone(pid)).toBe(true));
    expect(await r.host.send('late')).toMatchObject({ status: 'not-sent' });
    expect(r.clients).toHaveLength(1); // a destroyed chat never respawns
    expect(r.events.filter((e) => e.type === 'session-error')).toEqual([]);
  });

  it('settles an in-flight send once, without hanging, when destroyed mid-turn', async () => {
    const r = rig([{ fixture: fixturePath('s2') }], { modelId: MODEL });
    await r.host.start();
    const sending = r.host.send('make a file then cat it');
    await vi.waitFor(() => expect(r.asks).toHaveLength(1));
    await r.host.destroy();
    // The tool-call updates before the ask already proved delivery, so it settled delivered; a later steer would be uncertain.
    expect(await sending).toMatchObject({ status: 'delivered' });
  });

  it('runs two hosts at once without mixing their events', async () => {
    const a = rig([S1], { modelId: MODEL }, 'yc-a');
    const b = rig([S1], { modelId: MODEL }, 'yc-b');
    await Promise.all([a.host.start(), b.host.start()]);
    await Promise.all([a.host.send('one'), b.host.send('two')]);
    await vi.waitFor(() => { expect(types(a)).toContain('turn-complete'); expect(types(b)).toContain('turn-complete'); });
    expect(new Set(a.events.map((e) => e.sessionId))).toEqual(new Set(['yc-a']));
    expect(new Set(b.events.map((e) => e.sessionId))).toEqual(new Set(['yc-b']));
    expect(pidOf(a.clients[0])).not.toBe(pidOf(b.clients[0]));
    await a.host.destroy();
    expect(b.host.currentState).toBe('idle'); // one chat closing leaves the other alone
  });
});
