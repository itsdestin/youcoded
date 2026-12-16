// A real AgyManager and a real report channel around a tiny scripted agy: one chat starts a sub-agent, which asks to run a command.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AgyAcpClient, type AgyClientOptions } from '../src/main/agy/acp-client';
import { AgyManager } from '../src/main/agy/manager';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';
import { channelDrained, channelIn, removeDir, runWith, tempDir, writePlugin } from './helpers/agy-reports';

const CHILD = 'd70784cc-0000-4000-8000-000000000001';
const undo: Array<() => unknown> = [];
afterEach(async () => { for (const f of undo.splice(0).reverse()) await f(); });

async function chat() {
  const dir = writePlugin(tempDir());
  const channel = channelIn(dir);
  const events: TranscriptEvent[] = []; const hooks: HookEvent[] = [];
  const envs: Array<NonNullable<AgyClientOptions['env']>> = []; const clients: AgyAcpClient[] = [];
  const update = (u: Record<string, unknown>) => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: u } } });
  const out = (method: string, id: number) => ({ dir: 'out', msg: { jsonrpc: '2.0', method, id } });
  const answer = (id: number, result: unknown) => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
  const invoke = { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent', rawInput: {}, args: {} };
  const script = path.join(dir, 'script.jsonl');
  fs.writeFileSync(script, [
    out('initialize', 1), answer(1, {}), out('session/new', 2), answer(2, { sessionId: 'S' }), out('session/prompt', 3),
    update(invoke), update({ ...invoke, sessionUpdate: 'tool_call_update', status: 'completed' }),
    out('session/prompt', 4), // the test's second message lets the sub-agent ask, once its reports are in
    { dir: 'in', msg: { jsonrpc: '2.0', id: '1', method: 'session/request_permission', params: { sessionId: 'S',
      toolCall: { sessionUpdate: 'tool_call', toolCallId: `${CHILD}:x`, name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: '1' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const beforeChat = vi.fn(async () => undefined);
  const manager = new AgyManager({
    publish: { transcript: (_id, e) => events.push(e), hook: (h) => hooks.push(h), side: () => undefined },
    resolveCommand: () => process.execPath, reporter: { plugin: { beforeChat }, channel },
    hostOptions: () => ({ clientFactory: (o) => {
      envs.push(o.env ?? {});
      const client = new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, script], closeGraceMs: 5000 });
      clients.push(client);
      return client;
    } }),
  });
  undo.push(() => removeDir(dir), () => channel.stop(), () => manager.destroyAll());
  await manager.create('A', { cwd: dir });
  /** A hook run of this chat's agy. */
  const hook = async (payload: Record<string, unknown>) => {
    await runWith(process.execPath, ['report.js'], dir, envs[0] as Record<string, string>, JSON.stringify({ rootConversationId: 'S', ...payload }));
    await channelDrained(channel);
  };
  await manager.send('A', 'go');
  await vi.waitFor(() => expect(events.some((e) => e.type === 'tool-result')).toBe(true));
  const started = { hookEventName: 'PostToolUse', conversationId: 'S', toolCall: { id: 'c1', name: 'invoke_subagent', args: { Role: 'Line counter', TypeName: 'research' } }, result: `"conversationId":  "${CHILD}"` };
  const ends = () => events.flatMap((e) => (e.type === 'background-task' ? [e.data.backgroundTask.status] : []));
  return { manager, events, hooks, envs, clients, hook, started, ends, beforeChat };
}

it('gives the chat its own line, and nests a sub-agent\'s ask under the call that started it', async () => {
  const c = await chat();
  expect(c.beforeChat).toHaveBeenCalledOnce();
  await c.hook(c.started);
  void c.manager.send('A', 'and?');
  await vi.waitFor(() => expect(c.hooks).toHaveLength(1));
  expect(c.hooks[0].payload.specialist).toEqual({ childId: CHILD, agentType: 'research', title: 'Line counter', parentToolCallId: 'c1' });
  expect(c.events.at(-1)).toMatchObject({ type: 'tool-use', data: { toolName: 'Bash', parentAgentToolUseId: 'c1', agentId: CHILD } });
});

it('ignores an agy that somebody started from inside this chat', async () => {
  const c = await chat();
  const before = c.events.length;
  await c.hook({ ...c.started, conversationId: 'T', rootConversationId: 'T' });
  expect(c.events).toHaveLength(before);
});

it('closing the chat ends a running sub-agent and closes the line', async () => {
  const c = await chat();
  await c.hook(c.started);
  expect(c.ends()).toEqual([]);
  await c.manager.destroy('A');
  expect(c.ends()).toEqual(['stopped']);
  const before = c.events.length;
  await c.hook({ hookEventName: 'Stop', conversationId: CHILD, fullyIdle: true, terminationReason: 'ERROR' });
  expect(c.events).toHaveLength(before);
});

it('a crash of Antigravity ends a running sub-agent', async () => {
  const c = await chat();
  await c.hook(c.started);
  process.kill((c.clients[0] as unknown as { child: { pid: number } }).child.pid, 'SIGKILL');
  await vi.waitFor(() => expect(c.ends()).toEqual(['stopped']));
});
