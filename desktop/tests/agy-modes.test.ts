// Antigravity's modes: chosen, confirmed, saved, put back. The fake matches 1.5.32: four modes, a
// `current_mode_update` per change, "Unknown mode" otherwise, and Default in every new process.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AcpRpcError, AgyProcessError } from '../src/main/agy/acp-types';
import type { AgyHostOptions } from '../src/main/agy/host';
import { parseConfigOptions } from '../src/main/agy/config-options';
import { AgyManager, type AgyManagerDeps, type AgyPublishers } from '../src/main/agy/manager';
import { AgyStore } from '../src/main/agy/store';
import { claimOutsideApproval, resetOutsideCommentsForTests, setOutsideCommentsModeLookup, trackOutsideComments } from '../src/main/cc-outside-comments';
import { createPublish } from '../src/main/publish';
import { SessionRecords } from '../src/main/session-record';
import type { HookEvent } from '../src/shared/types';
import type { AgyConfigState } from '../src/shared/agy-model-types';
import { FAKE_AGY } from './helpers/agy-acp-harness';
import { opened, out, res, type Step } from './helpers/agy-manager-rig';
import { recordedLines } from './helpers/agy-replay';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-modes-'));
let n = 0;
const managers: AgyManager[] = [];
afterEach(async () => { resetOutsideCommentsForTests(); await Promise.all(managers.splice(0).map((m) => m.destroyAll())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

type Side = Parameters<AgyPublishers['side']>[1];
const MODES = ['default', 'accept-edits', 'auto', 'plan'];
const reported = (currentValue: string, values = MODES) => [
  { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
  { id: 'mode', category: 'mode', currentValue, options: values.map((value) => ({ value, name: value })) },
];
/** A process that opens the chat in Default and then says `pushes` (each after one message we send it). */
function script(method: 'session/new' | 'session/resume', offered = MODES, push?: object): string {
  const file = path.join(tmp, `s-${n++}.jsonl`);
  const line = (dir: string, msg: object) => JSON.stringify({ dir, msg: { jsonrpc: '2.0', ...msg } });
  const lines = [line('out', { method: 'initialize', id: 1 }), line('in', { id: 1, result: { protocolVersion: 1 } }), line('out', { method, id: 2 }), line('in', { id: 2, result: { sessionId: 'S', configOptions: reported('default', offered) } })];
  if (push) lines.push(line('out', { method: 'session/prompt', id: 3 }), line('in', { method: 'session/update', params: { sessionId: 'S', update: push } }), line('in', { id: 3, result: { stopReason: 'end_turn' } }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}
function rig(scripts: string[], store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-'))), host: Partial<AgyHostOptions> = {}, deps: Partial<AgyManagerDeps> = {}) {
  const sides: Side[] = []; const hooks: HookEvent[] = []; const logs: string[] = []; const clients: AgyAcpClient[] = [];
  const manager = new AgyManager({
    store, resolveCommand: () => process.execPath, publish: { transcript: () => undefined, hook: (h) => hooks.push(h), side: (_id, u) => sides.push(u) },
    hostOptions: () => ({ ...host, clientFactory: (o) => {
      const log = path.join(tmp, `sent-${n++}.jsonl`); fs.writeFileSync(log, ''); logs.push(log);
      const client = new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, scripts[Math.min(clients.length, scripts.length - 1)]], env: { AGY_FAKE_CONFIG: '1', AGY_FAKE_LOG: log }, closeGraceMs: 5000 });
      clients.push(client);
      rigged.beforeUse?.(client);
      return client;
    } }),
    ...deps,
  });
  managers.push(manager);
  const configs = () => sides.flatMap((s) => (s.kind === 'config' ? [s as unknown as AgyConfigState] : []));
  const rigged = {
    beforeUse: undefined as ((client: AgyAcpClient) => void) | undefined, manager, store, clients, configs, hooks, sides, sent: (i = 0) => fs.readFileSync(logs[i], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)), shown: () => configs().at(-1)?.mode,
    asked: (i = 0) => fs.readFileSync(logs[i], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.params?.configId === 'mode').map((m) => m.params.value),
  };
  return rigged;
}
const saved = async (store: AgyStore) => (await store.locate('yc-1'))?.mode;
async function chosen(mode: string) {
  const r = rig([script('session/new')]);
  await r.manager.create('yc-1', { cwd: tmp });
  expect(await r.manager.setMode('yc-1', mode)).toEqual({ status: 'switched' });
  await vi.waitFor(async () => expect(await saved(r.store)).toBe(mode));
  return r;
}

describe('choosing a mode', () => {
  it('shows what Antigravity reports, in its words and order, and saves nothing for a chat that never chose', async () => {
    const r = rig([script('session/new')]);
    await r.manager.create('yc-1', { cwd: tmp });
    expect(r.configs().at(-1)).toMatchObject({ mode: 'default', modes: MODES.map((value) => ({ value })) });
    expect(await saved(r.store)).toBeUndefined();
    expect(r.asked()).toEqual([]);
  });

  it('reports and saves the mode once Antigravity has confirmed it; an unoffered mode or an ended chat changes nothing', async () => {
    const r = await chosen('auto');
    expect(r.shown()).toBe('auto');
    expect(r.configs().at(-1)!.modes![2]).toEqual({ value: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' });
    expect(await r.manager.setMode('yc-1', 'yolo')).toMatchObject({ status: 'failed', reason: 'error' });
    expect(r.asked()).toEqual(['auto']);
    expect(r.shown()).toBe('auto');
    expect(await r.manager.setMode('nope', 'plan')).toEqual({ status: 'failed', reason: 'not-live' });
  });

  it('a chat whose process has ended says it is not running, and nothing is shown as changed', async () => {
    const r = rig([script('session/new')]);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.clients[0].close();
    expect(await r.manager.setMode('yc-1', 'plan')).toEqual({ status: 'failed', reason: 'not-live' });
    expect(r.shown()).toBe('default');
  });

  it('an answer that names another mode is not called a success', async () => {
    const r = rig([script('session/new')]);
    await r.manager.create('yc-1', { cwd: tmp });
    vi.spyOn(r.clients[0], 'setConfigOption').mockResolvedValue({ configOptions: reported('default') });
    expect(await r.manager.setMode('yc-1', 'plan')).toMatchObject({ status: 'failed', reason: 'error' });
    expect(r.shown()).toBe('default');
  });

  it('follows and saves a mode Antigravity changed by itself', async () => {
    const r = rig([script('session/new', MODES, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' })]);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.shown()).toBe('plan'));
    await vi.waitFor(async () => expect(await saved(r.store)).toBe('plan'));
  });

  it('never offers a mode that skips every question, should an update add one', () => {
    expect(parseConfigOptions(reported('default', [...MODES, 'yolo', 'bypass-permissions']))!.modes.map((m) => m.value)).toEqual(MODES);
  });

  it('reads the four modes real Antigravity reports', () => {
    const setup = recordedLines('mode-auto').find((l) => l.dir === 'in' && (l.msg.result as any)?.sessionId)!.msg.result as { configOptions: unknown };
    expect(parseConfigOptions(setup.configOptions)).toMatchObject({ mode: 'default', modes: [
      { value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'auto', name: 'Auto' }, { value: 'plan', name: 'Plan' }] });
  });
});

describe('the choice survives', () => {
  it('a reopened chat: Antigravity comes back in Default, so the saved mode is set again', async () => {
    const { store, manager } = await chosen('accept-edits');
    await manager.destroy('yc-1');
    const b = rig([script('session/resume')], store);
    await b.manager.resume('yc-1');
    expect(b.asked()).toEqual(['accept-edits']);
    expect(b.shown()).toBe('accept-edits');
    expect(await saved(store)).toBe('accept-edits');
  });

  it('a process that died: the next message reopens the chat in its mode', async () => {
    const r = rig([script('session/new'), script('session/resume', MODES, { sessionUpdate: 'x' })]);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.setMode('yc-1', 'plan');
    await r.clients[0].close();
    await r.manager.send('yc-1', 'still there?');
    expect(r.asked(1)).toEqual(['plan']);
    expect(r.shown()).toBe('plan');
  });

  it('Clear: the new conversation opens in Default, so the mode is set again', async () => {
    const r = rig([script('session/new')]);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.setMode('yc-1', 'auto');
    expect(await r.manager.clear('yc-1')).toEqual({ ok: true });
    expect(r.asked(1)).toEqual(['auto']);
    expect(r.shown()).toBe('auto');
    await r.store.flush(tmp, 'yc-1'); // the saves are queued, not awaited: read once they have all landed
    expect(await saved(r.store)).toBe('auto');
  });

  it('Clear right after a reopen keeps the mode too', async () => {
    const { store, manager } = await chosen('plan');
    await manager.destroy('yc-1');
    const b = rig([script('session/resume'), script('session/new')], store);
    await b.manager.resume('yc-1');
    expect(await b.manager.clear('yc-1')).toEqual({ ok: true });
    expect(b.asked(1)).toEqual(['plan']);
    expect(b.shown()).toBe('plan');
  });

  it('a slow answer while reopening does not close the chat: it opens in the real mode, and a late change is followed', async () => {
    const { store, manager } = await chosen('plan');
    await manager.destroy('yc-1');
    const b = rig([script('session/resume', MODES, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' })], store);
    b.beforeUse = (client) => { vi.spyOn(client, 'setConfigOption').mockRejectedValue(new AgyProcessError('agy did not answer', 'timed-out')); };
    await b.manager.resume('yc-1');
    expect(b.shown()).toBe('default');
    expect(await b.manager.send('yc-1', 'go')).toMatchObject({ status: 'delivered' });
    await vi.waitFor(() => expect(b.shown()).toBe('plan'));
    await vi.waitFor(async () => expect(await saved(store)).toBe('plan'));
  });

  it('unless Antigravity no longer takes it: the chip shows the real mode, and a later reopen does not jump back', async () => {
    const { store, manager } = await chosen('auto');
    await manager.destroy('yc-1');
    const b = rig([script('session/resume', ['default', 'plan'])], store);
    await b.manager.resume('yc-1');
    expect(b.asked()).toEqual([]);
    expect(b.shown()).toBe('default');
    await vi.waitFor(async () => expect(await saved(store)).toBe('default'));
  });
});

describe('a mode beside what else the chat can be doing', () => {
  const steps = (...list: Step[]): string => { const file = path.join(tmp, `s-${n++}.jsonl`); fs.writeFileSync(file, list.map((s) => JSON.stringify(s)).join('\n') + '\n'); return file; };
  const fresh = opened('S', { configOptions: reported('default') });
  const resumed = script('session/resume', MODES, { sessionUpdate: 'x' });
  /** What "signed in to another account" does to every open chat. */
  const signInChanged = (r: ReturnType<typeof rig>) => (r.manager as unknown as { accountChanged(): void }).accountChanged();

  it('a new sign-in replaces the process: the chat goes on in its mode', async () => {
    const r = rig([script('session/new'), resumed]);
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.setMode('yc-1', 'plan');
    signInChanged(r);
    expect(await r.manager.send('yc-1', 'hello')).toMatchObject({ status: 'delivered' });
    expect(r.asked(1)).toEqual(['plan']);
    expect(r.shown()).toBe('plan');
  });

  it('chosen between a new sign-in and the next message, it really changes now, and again in the new process', async () => {
    const r = rig([script('session/new'), resumed]);
    await r.manager.create('yc-1', { cwd: tmp });
    signInChanged(r);
    expect(await r.manager.setMode('yc-1', 'accept-edits')).toEqual({ status: 'switched' });
    expect([r.asked(0), r.shown()]).toEqual([['accept-edits'], 'accept-edits']);
    await r.manager.send('yc-1', 'hello');
    expect([r.asked(1), r.shown()]).toEqual([['accept-edits'], 'accept-edits']);
  });

  it('refused by a process with an old sign-in, the person is told to send a message, not to try again', async () => {
    const r = rig([script('session/new')]);
    await r.manager.create('yc-1', { cwd: tmp });
    signInChanged(r);
    vi.spyOn(r.clients[0], 'setConfigOption').mockRejectedValue(new AcpRpcError(-32000, 'Authentication required'));
    expect(await r.manager.setMode('yc-1', 'plan')).toEqual({ status: 'failed', reason: 'not-live' });
    expect(r.shown()).toBe('default');
  });

  it('a lost sign-in found while the mode is put back does not give the mode up', async () => {
    const { store, manager } = await chosen('plan');
    await manager.destroy('yc-1');
    const b = rig([script('session/resume')], store);
    b.beforeUse = (client) => { vi.spyOn(client, 'setConfigOption').mockRejectedValue(new AcpRpcError(-32000, 'Authentication required')); };
    await expect(b.manager.resume('yc-1')).rejects.toThrow('sign in');
    expect(await saved(store)).toBe('plan');
  });

  it('a saved chat waits for the first-use notice with its mode and saved answers untouched, and opens with both', async () => {
    const { store, manager } = await chosen('auto');
    await manager.destroy('yc-1');
    let accepted = false;
    const plugin = { beforeChat: async () => undefined, accept: async () => { accepted = true; }, notice: async () => ({ needed: !accepted, plugin: true }), status: vi.fn(), install: vi.fn(), remove: vi.fn() };
    const call = { toolCallId: 'c1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'npm test' } };
    const b = rig([steps(out('initialize', 1), res(1), out('session/resume', 2), res(2, { configOptions: reported('default') }), out('session/prompt', 3),
      { dir: 'in', msg: { jsonrpc: '2.0', id: 'q', method: 'session/request_permission', params: { sessionId: 'S', toolCall: call, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } } },
      { dir: 'out', msg: { jsonrpc: '2.0', id: 'q' } }, res(3, { stopReason: 'end_turn' }))], store, {}, {
      reporter: { plugin, channel: { open: async () => null } }, rules: { rulesFor: async () => [{ tool: 'Bash', pattern: 'npm test', action: 'allow', match: 'exact' }], remember: async () => undefined } });
    await expect(b.manager.resume('yc-1')).rejects.toMatchObject({ code: 'notice-required' });
    expect([b.clients.length, await saved(store)]).toEqual([0, 'auto']);
    await b.manager.requireNotice(true);
    await b.manager.resume('yc-1');
    expect([b.asked(), b.shown()]).toEqual([['auto'], 'auto']);
    await b.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(b.sent().find((m) => m.id === 'q')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } }));
    expect(b.hooks).toEqual([]);
  });

  it('chosen during a Compact that never ends: it counts at once, and the process that replaces this one is put in it', async () => {
    const timers: Array<() => void> = [];
    const r = rig([steps(...fresh, out('session/prompt', 3), res(3, { stopReason: 'end_turn' }), out('session/prompt', 4), out('session/cancel')), resumed], undefined, { later: (fn) => { timers.push(fn); return () => undefined; } });
    await r.manager.create('yc-1', { cwd: tmp });
    await r.manager.send('yc-1', 'hello');
    const compacting = r.manager.compact('yc-1');
    await vi.waitFor(() => expect(r.sent().filter((m) => m.method === 'session/prompt')).toHaveLength(2));
    expect(await r.manager.setMode('yc-1', 'accept-edits')).toEqual({ status: 'switched' });
    expect(r.shown()).toBe('accept-edits');
    timers[0]();
    await vi.waitFor(() => expect(timers).toHaveLength(2));
    timers[1]();
    expect(await compacting).toMatchObject({ ok: false });
    await r.manager.send('yc-1', 'still there?');
    expect([r.asked(1), r.shown()]).toEqual([['accept-edits'], 'accept-edits']);
  });

  const form = recordedLines('ask-accept').find((l) => l.msg.method === 'elicitation/create')!.msg.params as Record<string, unknown>;
  it.each([
    ['approval', 'session/request_permission', { toolCall: { toolCallId: 'c1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] }, { outcome: { outcome: 'selected', optionId: 'allow' } }],
    ['question', 'elicitation/create', { ...form, toolCallId: undefined }, { action: 'decline' }],
  ] as const)('chosen with an open %s, the card stays open and keeps its answer, and nothing answers it', async (_name, method, params, reply) => {
    const r = rig([steps(...fresh, out('session/prompt', 3), { dir: 'in', msg: { jsonrpc: '2.0', id: 'q', method, params: { ...params, sessionId: 'S' } } }, { dir: 'out', msg: { jsonrpc: '2.0', id: 'q' } }, res(3, { stopReason: 'end_turn' }))]);
    await r.manager.create('yc-1', { cwd: tmp });
    void r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.hooks).toHaveLength(1));
    expect(await r.manager.setMode('yc-1', 'auto')).toEqual({ status: 'switched' });
    expect(r.hooks).toHaveLength(1);
    const answer = () => r.sent().find((m) => m.id === 'q')?.result;
    expect(answer()).toBeUndefined();
    expect(r.manager.respondPermission(r.hooks[0].payload._requestId as string, { decision: { behavior: method === 'elicitation/create' ? 'deny' : 'allow' } })).toBe(true);
    await vi.waitFor(() => expect(answer()).toEqual(reply));
  });

  // WHY only Auto: the note "<mode> starts with your next message" must be true. Auto chosen during a reply waits for the next message on agy 1.6.0
  // (v160-auto-midturn); Accept edits counted from the next step on agy 1.5.32 (mode-midturn) and was not measured mid-reply on 1.6.0. Plan and Default were never measured mid-reply,
  // so no note is promised for them (grader G4).
  it('during a reply, only Auto is noted as starting with the next message; Accept edits, Plan and Default are not', async () => {
    const r = rig([steps(...fresh, out('session/prompt', 3))]);
    await r.manager.create('yc-1', { cwd: tmp });
    void r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.sent().some((m) => m.method === 'session/prompt')).toBe(true));
    const notes = () => r.sides.filter((s) => s.kind === 'mode-later').map((s) => (s as { mode: string | null }).mode);
    for (const mode of ['accept-edits', 'plan', 'default']) expect(await r.manager.setMode('yc-1', mode)).toEqual({ status: 'switched' });
    expect(notes()).toEqual([]);
    expect(await r.manager.setMode('yc-1', 'auto')).toEqual({ status: 'switched' });
    expect(notes()).toEqual(['auto']);
    expect(await r.manager.setMode('yc-1', 'accept-edits')).toEqual({ status: 'switched' });
    expect(notes()).toEqual(['auto', null]); // the Auto note no longer names the chat's mode
  });
});

describe('Antigravity\'s mode never becomes the app\'s own permission mode', () => {
  // WHY: cc-outside-comments.ts lets Word and Excel files outside the project through unasked when the app's mode is "auto".
  it.each(MODES)('%s: the check on Word and Excel files outside the project stays on, and a screen that opens later learns the mode', async (mode) => {
    const records = new SessionRecords({});
    records.begin('yc-1');
    const publish = createPublish({ records, toWindows: () => undefined, toSockets: () => undefined });
    setOutsideCommentsModeLookup((id) => records.facts(id)?.permissionMode); // as create-runtime.ts wires it
    const chats = new EventEmitter();
    trackOutsideComments(chats);
    chats.emit('doc-comments-mcp-attached', 'yc-1', tmp, 'token', 'server');
    for (const update of [{ kind: 'config', family: { id: 'a', name: 'A' }, levels: [], mode, modes: [] }, { kind: 'mode', currentModeId: mode }]) publish('yc-1', 'agy:side-update', { sessionId: 'yc-1', update });
    expect(records.facts('yc-1')?.permissionMode ?? null).toBeNull();
    expect(await claimOutsideApproval('yc-1', '/elsewhere/budget.xlsx')).toBe(false);
    publish('yc-1', 'session:permission-mode', { sessionId: 'yc-1', mode: 'auto' }); // the control: the app's OWN "auto" is what opens it
    expect(await claimOutsideApproval('yc-1', '/elsewhere/budget.xlsx')).toBe(true);
    expect(records.liveFill('yc-1')).toContainEqual({ type: 'agy:side-update', payload: { sessionId: 'yc-1', update: expect.objectContaining({ kind: 'config', mode }) } });
  });
});
