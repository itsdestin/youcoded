// "What the assistant was given" for an Antigravity chat, delivered: a real AgyManager over the fake agy publishes the record on start
// and on resume, merges what agy reports (version, plan, model, effort, mode, window, offered commands) and publishes again only when
// the record changed. Rows can only be read from files the chat's own record names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { agyRigs, out, res, update, type Step } from './helpers/agy-manager-rig';
import { AgyStore } from '../src/main/agy/store';
import { AgyContextKeeper } from '../src/main/agy/context-keeper';
import type { AgyDisk, AgyPluginInfo } from '../src/main/agy/agy-context';
import type { SessionContext } from '../src/shared/types';

const { rig } = agyRigs();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-ctxk-'));
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const OPTIONS = [
  { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
  { id: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  { id: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
];
const META = { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } };
/** What agy 1.5.32+ sends before the first prompt: its commands and the window. */
const opening = (sessionId: string): Step[] => [
  update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal', description: 'Run until done.' }, { name: 'deploy', description: 'x' }] }),
  update(sessionId, { sessionUpdate: 'usage_update', used: 0, size: 1_048_576 }),
];
const started = (method: 'session/new' | 'session/resume', more: Step[] = []): Step[] => [
  out('initialize', 1), res(1, { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' } }),
  out(method, 2), res(2, { sessionId: 'S', configOptions: OPTIONS, _meta: META }), ...opening('S'), ...more,
];

const DISK: AgyDisk = {
  projectFiles: [path.join(tmp, 'GEMINI.md')],
  globalFiles: [],
  skills: [{ name: 'deploy', scope: 'project', description: 'Ship it', file: path.join(tmp, '.agents/skills/deploy/SKILL.md') }, { name: 'unoffered', scope: 'global', file: '/x/SKILL.md' }],
  mcpServers: [],
  hookFiles: [],
};
const PLUGINS: AgyPluginInfo[] = [{ name: 'demo', enabled: true, path: '/p/demo', skills: [], rules: [], mcpServers: ['pmcp'], hooks: [] }];

function withContext(scripts: Step[][], deps: Record<string, unknown> = {}) {
  const published: Array<{ id: string; context: SessionContext }> = [];
  const scan = vi.fn(async () => DISK);
  const listPlugins = vi.fn(async () => PLUGINS);
  const r = rig(scripts, { context: { scan, listPlugins, home: tmp }, ...deps }, { context: (id, context) => published.push({ id, context }) });
  return { ...r, published, scan, listPlugins, last: () => published[published.length - 1]?.context };
}

describe('an Antigravity chat publishes what it was given', () => {
  it('on start: the disk scan of its folder with agy’s plugin list, then everything agy reported, in one record', async () => {
    const r = withContext([started('session/new')]);
    await r.manager.create('yc-1', { cwd: tmp });
    await vi.waitFor(() => expect(r.last()?.engineFacts?.version).toBe('1.6.1'));
    expect(r.scan).toHaveBeenCalledWith(tmp, tmp, PLUGINS);
    await vi.waitFor(() => expect(r.last()?.contextWindowTokens).toBe(1_048_576));
    expect(r.last()).toMatchObject({
      assembledBy: 'antigravity', modelLabel: 'Gemini 4 Neon',
      engineFacts: { effort: 'High', mode: 'Default', plan: 'Google AI Pro', version: '1.6.1' },
      projectInstructions: { path: path.join(tmp, 'GEMINI.md') },
      skills: [{ id: 'deploy', label: 'deploy', description: 'Ship it', scope: 'project' }],
      engineCommands: [{ name: 'goal', description: 'Run until done.' }],
      plugins: [{ name: 'demo', enabled: true }],
    });
    expect(r.published.every((p) => p.id === 'yc-1')).toBe(true);
  });

  it('on resume as well, scanning the saved chat’s own folder', async () => {
    const store = new AgyStore(path.join(tmp, 'home-resume'));
    await store.create({ v: 1, provider: 'antigravity', sessionId: 'yc-2', acpSessionId: 'S', cwd: tmp, createdAt: Date.now() });
    const r = withContext([started('session/resume')], { store });
    await r.manager.resume('yc-2');
    await vi.waitFor(() => expect(r.last()?.engineFacts).toMatchObject({ version: '1.6.1', plan: 'Google AI Pro' }));
    expect(r.scan).toHaveBeenCalledWith(tmp, tmp, PLUGINS);
    expect(r.published.every((p) => p.id === 'yc-2')).toBe(true);
  });

  it('publishes again when the mode changes, and not at all for updates that change nothing it shows', async () => {
    const published: SessionContext[] = [];
    const keeper = new AgyContextKeeper({ scan: async () => DISK, listPlugins: async () => [], home: tmp }, (_id, c) => published.push(c));
    keeper.reset('c');
    keeper.noteSide('c', { kind: 'config', family: { id: 'f', name: 'Gemini 4 Neon' }, levels: [], mode: 'default', modes: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] });
    expect(published).toEqual([]); // nothing before the scan: a record without its files would say "no rules"
    await keeper.describe('c', tmp, ['youcoded'], () => true);
    expect(published.map((c) => c.engineFacts?.mode)).toEqual(['Default']);
    keeper.noteSide('c', { kind: 'plan' });
    keeper.noteSide('c', { kind: 'usage', size: 0 }); // an unknown window size says nothing new
    keeper.noteSide('c', { kind: 'mode', currentModeId: 'default' });
    expect(published).toHaveLength(1);
    keeper.noteSide('c', { kind: 'mode', currentModeId: 'plan' });
    expect(published.map((c) => c.engineFacts?.mode)).toEqual(['Default', 'Plan']);
    expect(published[1].toolServers).toEqual([{ name: 'youcoded', source: 'youcoded', enabled: true }]);
  });

  it('a plugin list that cannot be had leaves plugins out instead of saying there are none', async () => {
    const r = withContext([started('session/new')]);
    r.listPlugins.mockResolvedValueOnce(null as never);
    await r.manager.create('yc-4', { cwd: tmp });
    await vi.waitFor(() => expect(r.last()).toBeDefined());
    expect(r.last()!.plugins).toBeUndefined();
    expect(r.scan).toHaveBeenCalledWith(tmp, tmp, []);
  });

  it('a chat closed before the scan finished publishes nothing', async () => {
    let release!: (d: AgyDisk) => void;
    const r = withContext([started('session/new')]);
    r.scan.mockImplementationOnce(() => new Promise<AgyDisk>((resolve) => { release = resolve; }));
    await r.manager.create('yc-5', { cwd: tmp });
    await vi.waitFor(() => expect(r.scan).toHaveBeenCalled());
    await r.manager.destroy('yc-5');
    release(DISK);
    await new Promise((resolve) => setImmediate(resolve)); // settle: the scan's answer has been handled
    expect(r.published).toEqual([]);
  });

  it('names a row’s file only from its own record, and nothing for a chat it does not run', async () => {
    const r = withContext([started('session/new')]);
    await r.manager.create('yc-6', { cwd: tmp });
    await vi.waitFor(() => expect(r.last()).toBeDefined());
    expect(r.manager.contextFile('yc-6', 'project', path.join(tmp, 'GEMINI.md'))).toBe(path.join(tmp, 'GEMINI.md'));
    expect(r.manager.contextFile('yc-6', 'skill', 'deploy')).toBe(DISK.skills[0].file);
    expect(r.manager.contextFile('yc-6', 'project', '/etc/hostname')).toBeNull();
    expect(r.manager.contextFile('not-agy', 'project', path.join(tmp, 'GEMINI.md'))).toBeUndefined();
  });
});
