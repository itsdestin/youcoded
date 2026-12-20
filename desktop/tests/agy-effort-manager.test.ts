import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyManager } from '../src/main/agy/manager';
import { AgyStore } from '../src/main/agy/store';
import { FAKE_AGY } from './helpers/agy-acp-harness';

// The manager keeps the person's family/level choice in the saved chat header and re-applies it on resume; a chat that never chose keeps agy's defaults.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-effort-mgr-'));
let n = 0;
const managers: AgyManager[] = [];
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.destroyAll())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const lv = (...v: string[]) => v.map((value) => ({ value, name: value === 'xhigh' ? 'Extra' : value[0].toUpperCase() + value.slice(1) }));
const options = [
  { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] },
  { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: lv('low', 'medium', 'high', 'xhigh') },
];
function script(method: 'session/new' | 'session/resume'): string {
  const file = path.join(tmp, `s-${n++}.jsonl`);
  const steps = [{ dir: 'out', msg: { jsonrpc: '2.0', method: 'initialize', id: 1 } }, { dir: 'in', msg: { jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } } },
    { dir: 'out', msg: { jsonrpc: '2.0', method, id: 2 } }, { dir: 'in', msg: { jsonrpc: '2.0', id: 2, result: { sessionId: 'S', configOptions: options } } }];
  fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  return file;
}
function rig(first: 'session/new' | 'session/resume', store: AgyStore) {
  const logs: string[] = [];
  const manager = new AgyManager({
    store, resolveCommand: () => process.execPath,
    hostOptions: () => ({ clientFactory: (o) => {
      const log = path.join(tmp, `sent-${n++}.jsonl`); fs.writeFileSync(log, ''); logs.push(log);
      return new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, script(first)], env: { AGY_FAKE_CONFIG: '1', AGY_FAKE_LOG: log }, closeGraceMs: 5000 });
    } }),
  });
  managers.push(manager);
  return { manager, sent: () => logs.flatMap((l) => fs.readFileSync(l, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x) as Record<string, any>)) };
}

describe('AgyManager family and effort persistence', () => {
  it('a new chat that never chose writes no model and no effort to its header', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const r = rig('session/new', store);
    await r.manager.create('yc-1', { cwd: tmp });
    const header = await store.locate('yc-1');
    expect(header?.model).toBeUndefined();
    expect(header?.effort).toBeUndefined();
  });

  it('saves the family and the level when chosen, and a resume re-applies the family THEN the level', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const a = rig('session/new', store);
    await a.manager.create('yc-1', { cwd: tmp });
    expect(await a.manager.setModel('yc-1', 'gemini-4-carbon')).toEqual({ status: 'switched' });
    expect(await a.manager.setEffort('yc-1', 'low')).toEqual({ status: 'switched' });
    expect(await store.locate('yc-1')).toMatchObject({ model: 'gemini-4-carbon', effort: 'low' });
    await a.manager.destroy('yc-1');
    const b = rig('session/resume', store);
    await b.manager.resume('yc-1');
    expect(b.sent().filter((m) => m.method?.startsWith('session/set')).map((m) => [m.params.configId, m.params.value])).toEqual([['model', 'gemini-4-carbon'], ['thought_level', 'low']]);
  });

  it('choosing only a level on a never-chosen chat saves just the level; a resume re-applies only it', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const a = rig('session/new', store);
    await a.manager.create('yc-1', { cwd: tmp });
    await a.manager.setEffort('yc-1', 'medium');
    const header = await store.locate('yc-1');
    expect(header?.model).toBeUndefined();
    expect(header?.effort).toBe('medium');
    await a.manager.destroy('yc-1');
    const b = rig('session/resume', store);
    await b.manager.resume('yc-1');
    expect(b.sent().filter((m) => m.method?.startsWith('session/set')).map((m) => [m.params.configId, m.params.value])).toEqual([['thought_level', 'medium']]);
  });

  // Review fix (task 40): a family and level chosen on the unopened chat's chip arrive as resume options; applied in order, and
  // saved like a live choice so the next reopen keeps them.
  it('a resume given a family and level applies both and saves them to the header', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const a = rig('session/new', store);
    await a.manager.create('yc-1', { cwd: tmp });
    await a.manager.destroy('yc-1');
    const b = rig('session/resume', store);
    await b.manager.resume('yc-1', { modelId: 'gemini-4-carbon', effort: 'low' });
    expect(b.sent().filter((m) => m.method?.startsWith('session/set')).map((m) => [m.params.configId, m.params.value])).toEqual([['model', 'gemini-4-carbon'], ['thought_level', 'low']]);
    expect(await store.locate('yc-1')).toMatchObject({ model: 'gemini-4-carbon', effort: 'low' });
  });

  // Re-review R2 (task 40): reopen reports a refused family and goes on; like a live switch, only what agy took is saved.
  it('a resume given a family agy refuses saves neither it nor the level, and the chat keeps its saved choice', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const a = rig('session/new', store);
    await a.manager.create('yc-1', { cwd: tmp });
    await a.manager.setEffort('yc-1', 'medium');
    await a.manager.destroy('yc-1');
    const b = rig('session/resume', store);
    await b.manager.resume('yc-1', { modelId: 'gemini-9-nope', effort: 'low' });
    const header = await store.locate('yc-1');
    expect(header?.model).toBeUndefined();
    expect(header?.effort).toBe('medium');
  });

  // Re-review R1 (task 40): the pick applies once; a plain reopen afterwards uses what is saved, including a later live choice.
  it('after a resume with a pick, a later live choice is what the next plain resume applies', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const a = rig('session/new', store);
    await a.manager.create('yc-1', { cwd: tmp });
    await a.manager.destroy('yc-1');
    const b = rig('session/resume', store);
    await b.manager.resume('yc-1', { modelId: 'gemini-4-carbon', effort: 'low' });
    await b.manager.setModel('yc-1', 'gemini-4-neon');
    await b.manager.setEffort('yc-1', 'high');
    await b.manager.destroy('yc-1');
    const c = rig('session/resume', store);
    await c.manager.resume('yc-1');
    expect(c.sent().filter((m) => m.method?.startsWith('session/set')).map((m) => [m.params.configId, m.params.value])).toEqual([['model', 'gemini-4-neon'], ['thought_level', 'high']]);
    expect(await store.locate('yc-1')).toMatchObject({ model: 'gemini-4-neon', effort: 'high' });
  });

  it('a refused level comes back with agy\'s own words and the header is untouched', async () => {
    const store = new AgyStore(fs.mkdtempSync(path.join(tmp, 'home-')));
    const r = rig('session/new', store);
    await r.manager.create('yc-1', { cwd: tmp });
    const answer = await r.manager.setEffort('yc-1', 'ultra');
    expect(answer).toMatchObject({ status: 'failed', reason: 'error', detail: expect.stringContaining('invalid value "ultra" for config option thought_level') });
    expect((await store.locate('yc-1'))?.effort).toBeUndefined();
    expect(await r.manager.setEffort('nope', 'low')).toEqual({ status: 'failed', reason: 'not-live' });
  });
});
