// A real AgyManager and a real report channel around a tiny scripted agy: one chat starts a sub-agent, which asks to run a command.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient, type AgyClientOptions } from '../src/main/agy/acp-client';
import { AgyManager, type AgyManagerDeps } from '../src/main/agy/manager';
import { AgyReporterPlugin, REPORTER_PLUGIN } from '../src/main/agy/reporter-plugin';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';
import { channelDrained, channelIn, removeDir, runWith, tempDir, writePlugin } from './helpers/agy-reports';

const CHILD = 'd70784cc-0000-4000-8000-000000000001';
const undo: Array<() => unknown> = [];
afterEach(async () => { for (const f of undo.splice(0).reverse()) await f(); });

async function chat(over: { open?: () => Promise<never>; skills?: AgyManagerDeps['skills']; beforeChat?: () => Promise<void>; plugin?: (dir: string) => AgyReporterPlugin; /** the plugin's files, once installed */ files?: string } = {}) {
  const dir = writePlugin(tempDir());
  const channel = channelIn(dir);
  const events: TranscriptEvent[] = []; const hooks: HookEvent[] = [];
  const envs: Array<NonNullable<AgyClientOptions['env']>> = []; const clients: AgyAcpClient[] = [];
  const update = (u: Record<string, unknown>) => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: u } } });
  const out = (method: string, id: number) => ({ dir: 'out', msg: { jsonrpc: '2.0', method, id } });
  const answer = (id: number, result: unknown) => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
  const invoke = { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent', rawInput: { Role: 'Line counter', TypeName: 'research' }, args: {} };
  const script = path.join(dir, 'script.jsonl');
  fs.writeFileSync(script, [
    out('initialize', 1), answer(1, {}), out('session/new', 2), answer(2, { sessionId: 'S' }), out('session/prompt', 3),
    update(invoke), update({ ...invoke, sessionUpdate: 'tool_call_update', status: 'completed' }),
    out('session/prompt', 4), // the test's second message lets the sub-agent ask, once its reports are in
    { dir: 'in', msg: { jsonrpc: '2.0', id: '1', method: 'session/request_permission', params: { sessionId: 'S',
      toolCall: { sessionUpdate: 'tool_call', toolCallId: `${CHILD}:x`, name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: '1' } },
    update({ sessionUpdate: 'tool_call_update', toolCallId: `${CHILD}:x`, name: 'run_command', kind: 'execute', status: 'failed', rawInput: { CommandLine: 'ls' } }), answer(3, { stopReason: 'end_turn' }), answer(4, { stopReason: 'end_turn' }),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const beforeChat = vi.fn(over.beforeChat ?? (async () => undefined));
  const plugin = over.plugin?.(dir) ?? { beforeChat, accept: vi.fn(), notice: async () => ({ needed: false, plugin: true }), status: vi.fn(), install: vi.fn(), remove: vi.fn() };
  const manager = new AgyManager({
    publish: { transcript: (_id, e) => events.push(e), hook: (h) => hooks.push(h), side: () => undefined },
    resolveCommand: () => process.execPath, reporter: { plugin, channel: over.open ? { open: over.open } : channel }, ...(over.skills ? { skills: over.skills } : {}),
    hostOptions: () => ({ clientFactory: (o) => {
      envs.push(o.env ?? {});
      const client = new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, script], closeGraceMs: 5000 });
      clients.push(client);
      return client;
    } }),
  });
  undo.push(() => removeDir(dir), () => channel.stop(), () => manager.destroyAll());
  if (over.plugin) {
    await expect(manager.create('A', { cwd: dir })).rejects.toMatchObject({ code: 'notice-required' });
    await manager.requireNotice(true); // Continue on the notice
  }
  await manager.create('A', { cwd: dir });
  /** A hook run of this chat's agy. */
  const hook = async (payload: Record<string, unknown>) => {
    await runWith(process.execPath, ['report.cjs'], over.files ? path.join(dir, over.files) : dir, envs[0] as Record<string, string>, JSON.stringify({ rootConversationId: 'S', ...payload }));
    await channelDrained(channel);
  };
  await manager.send('A', 'go');
  await vi.waitFor(() => expect(events.some((e) => e.type === 'tool-result')).toBe(true));
  const started = { hookEventName: 'PostToolUse', conversationId: 'S', toolCall: { id: 'c1', name: 'invoke_subagent', args: {} }, result: `"conversationId":  "${CHILD}"` };
  const ends = () => events.flatMap((e) => (e.type === 'background-task' ? [e.data.backgroundTask.status] : []));
  expect(manager.reporterPlugin).toBe(plugin);
  return { dir, manager, events, hooks, envs, clients, hook, started, ends, beforeChat };
}

/** The real plugin code over a scripted `agy plugin`; what it installs lands in `<dir>/installed`. */
function realPlugin(dir: string, commands: string[] = [], installCode = 0): AgyReporterPlugin {
  let listed: unknown[] = [];
  return new AgyReporterPlugin({ resolveAgy: async () => '/bin/agy', youcodedDir: path.join(dir, 'yc'), homeDir: dir, platform: 'linux', run: async (_agy, args) => {
    commands.push(args[0] === 'plugin' ? args[1] : args[0]);
    if (args[1] === 'install' && installCode) return { code: installCode, stdout: '', stderr: 'no room' };
    if (args[1] === 'install') {
      fs.cpSync(args[2], path.join(dir, 'installed'), { recursive: true });
      const { version } = JSON.parse(fs.readFileSync(path.join(args[2], 'plugin.json'), 'utf8'));
      listed = [{ name: REPORTER_PLUGIN, enabled: true, version }];
    }
    if (args[1] === 'uninstall') listed = [];
    return { code: 0, stdout: args[0] === '--version' ? '1.5.32' : JSON.stringify(listed), stderr: '' };
  } });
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

it('accepting the first-use notice adds the plugin once, before that chat starts, and its sub-agent\'s steps show while they happen', async () => {
  const commands: string[] = [];
  const c = await chat({ files: 'installed', plugin: (dir) => {
    return realPlugin(dir, commands);
  } });
  expect(commands).toEqual(['--version', 'list', 'install']);
  await c.hook(c.started);
  await c.hook({ hookEventName: 'PostToolUse', conversationId: CHILD, toolCall: { id: 's1', name: 'read_file', args: { Path: '/a' } }, result: 'x' });
  expect(c.events.filter((e) => (e.data as { parentAgentToolUseId?: string }).parentAgentToolUseId === 'c1').map((e) => e.type)).toEqual(['tool-use', 'tool-result']);
  await c.manager.create('B', { cwd: c.dir });
  expect(commands.filter((name) => name === 'install')).toHaveLength(1);
});

describe('a sub-agent nobody reports on, after Continue on the notice, reads as simply over', () => {
  const endOf = (c: Awaited<ReturnType<typeof chat>>, id: string) => c.events.flatMap((e) => (e.type === 'background-task' && e.sessionId === id ? [e.data.backgroundTask] : []));

  it('when the plugin could not be installed', async () => {
    const c = await chat({ plugin: (dir) => realPlugin(dir, [], 1) });
    await c.manager.destroy('A');
    expect(endOf(c, 'A')).toMatchObject([{ status: 'ended', ending: 'unheard' }]);
  });

  it('when it is removed on the settings card: in the chat open at that moment, and in a new one, which is not asked again', async () => {
    const c = await chat({ plugin: (dir) => realPlugin(dir) });
    expect(await c.manager.reporterPlugin!.remove()).toEqual({ ok: true });
    await c.manager.create('B', { cwd: c.dir });
    await c.manager.send('B', 'go');
    await vi.waitFor(() => expect(c.events.some((e) => e.type === 'tool-result' && e.sessionId === 'B')).toBe(true));
    for (const id of ['A', 'B']) {
      await c.manager.destroy(id);
      expect(endOf(c, id), id).toMatchObject([{ status: 'ended', ending: 'unheard' }]);
    }
  });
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

it('starts and works without reports when the line cannot be opened', async () => {
  const c = await chat({ open: async () => { throw new Error('no line'); } });
  expect(c.envs[0]).not.toHaveProperty('YC_AGY_REPORT_TOKEN');
  expect(c.events.some((e) => e.type === 'tool-result')).toBe(true);
});

// `agy plugin` commands run one at a time. The skills import can be many of them, and our one check must not wait behind it.
it('checks the reporter plugin before the skills import', async () => {
  const order: string[] = [];
  await chat({ beforeChat: async () => { order.push('reporter'); }, skills: { beforeChat: async () => { order.push('skills'); return { ran: false, reason: 'timeout' }; }, noteSkillsChanged: () => undefined } });
  expect(order).toEqual(['reporter', 'skills']);
});

it('a sub-agent whose only step got a No from the person reads not run, also when it says it has ended', async () => {
  const c = await chat();
  await c.hook(c.started);
  void c.manager.send('A', 'and?');
  await vi.waitFor(() => expect(c.hooks).toHaveLength(1));
  c.manager.respondPermission(c.hooks[0].payload._requestId as string, { decision: { behavior: 'deny' } });
  await vi.waitFor(() => expect(c.events.some((e) => e.type === 'turn-complete')).toBe(true));
  await c.hook({ hookEventName: 'Stop', conversationId: CHILD, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' });
  for (const e of c.events) if (e.type === 'background-task') expect(e.data.backgroundTask).toMatchObject({ status: 'stopped', ending: 'not-run' });
  expect(c.ends().length).toBeGreaterThan(0);
});
