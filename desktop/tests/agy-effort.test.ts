import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyHost, type AgyHostOptions, type AgyChatUpdate } from '../src/main/agy/host';
import { FAKE_AGY } from './helpers/agy-acp-harness';

// Family and thinking level are TWO config options (measured against the real agy, 2026-12-14). The fake runs with AGY_FAKE_CONFIG=1: it
// answers session/set_config_option itself with agy's per-family level lists. Waits are on events/vi.waitFor, never sleeps.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-effort-'));
let n = 0;
const hosts: AgyHost[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((h) => h.destroy())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const FAMILIES = [['gemini-4-neon', 'Gemini 4 Neon'], ['gemini-4-carbon', 'Gemini 4 Carbon'], ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'], ['claude-opus-5-5', 'Claude Opus 5.5']];
const setupOptions = [
  { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: FAMILIES.map(([value, name]) => ({ value, name })) },
  { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value === 'xhigh' ? 'Extra' : value[0].toUpperCase() + value.slice(1) })) },
];
/** initialize + session/new (answering real-shaped configOptions) + a prompt that ends at once; `resume` swaps session/new for session/resume. */
function script(resume = false): string {
  const file = path.join(tmp, `s-${n++}.jsonl`);
  const out = (method: string, id: number) => ({ dir: 'out', msg: { jsonrpc: '2.0', method, id } });
  const res = (id: number, result: unknown) => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
  const steps = [out('initialize', 1), res(1, { protocolVersion: 1 }), out(resume ? 'session/resume' : 'session/new', 2), res(2, { sessionId: 'S', configOptions: setupOptions })];
  fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  return file;
}

function rig(over: Partial<AgyHostOptions> = {}, resume = false) {
  const sides: AgyChatUpdate[] = []; const logs: string[] = []; const events: Array<{ type: string; data?: unknown }> = [];
  const host = new AgyHost({
    sessionId: 'yc-1', cwd: tmp, onSideUpdate: (u) => sides.push(u), onTranscriptEvent: (e) => events.push(e),
    clientFactory: (options) => {
      const log = path.join(tmp, `sent-${n++}.jsonl`); fs.writeFileSync(log, ''); logs.push(log);
      return new AgyAcpClient({ ...options, binaryPath: process.execPath, args: [FAKE_AGY, script(resume)], env: { AGY_FAKE_CONFIG: '1', AGY_FAKE_LOG: log }, closeGraceMs: 5000 });
    },
    ...over,
  });
  hosts.push(host);
  const sent = () => logs.flatMap((l) => fs.readFileSync(l, 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x) as Record<string, any>));
  const configs = () => sides.filter((s): s is Extract<AgyChatUpdate, { kind: 'config' }> => s.kind === 'config');
  return { host, sides, sent, configs, events };
}

describe('AgyHost family and effort', () => {
  it('a chat that never chose sends NO model and NO effort, and publishes agy\'s own defaults', async () => {
    const r = rig();
    await r.host.start();
    expect(r.sent().map((m) => m.method)).toEqual(['initialize', 'session/new']);
    expect(r.configs().at(-1)).toMatchObject({ family: { id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, level: { value: 'high', name: 'High' } });
    expect(r.configs().at(-1)!.levels.map((l) => l.name)).toEqual(['Low', 'Medium', 'High', 'Extra']);
  });

  it('switching family sends ONLY the model option, and the new family\'s levels are published (orchestrator: none)', async () => {
    const r = rig();
    await r.host.start();
    expect(await r.host.setModel('gemini-pro-orchestrator')).toEqual({ ok: true });
    const set = r.sent().filter((m) => m.method === 'session/set_config_option');
    expect(set.map((m) => m.params)).toEqual([{ sessionId: 'S', configId: 'model', value: 'gemini-pro-orchestrator' }]);
    expect(r.configs().at(-1)).toMatchObject({ kind: 'config', family: { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }, levels: [] });
    expect(r.configs().at(-1)).not.toHaveProperty('level');
  });

  it('switching to carbon drops Extra and agy keeps High; the level list follows what agy answered', async () => {
    const r = rig();
    await r.host.start();
    await r.host.setModel('gemini-4-carbon');
    expect(r.configs().at(-1)!.levels.map((l) => l.value)).toEqual(['low', 'medium', 'high']);
    expect(r.configs().at(-1)!.level?.value).toBe('high');
  });

  it('setEffort sends thought_level and publishes the new level', async () => {
    const r = rig();
    await r.host.start();
    expect(await r.host.setEffort('low')).toEqual({ ok: true });
    expect(r.sent().find((m) => m.method === 'session/set_config_option')!.params).toEqual({ sessionId: 'S', configId: 'thought_level', value: 'low' });
    expect(r.configs().at(-1)!.level).toEqual({ value: 'low', name: 'Low' });
  });

  it('a rejected set is reported with agy\'s real message and nothing is adopted', async () => {
    const r = rig();
    await r.host.start();
    await r.host.setModel('gemini-4-carbon');
    const result = await r.host.setEffort('xhigh'); // carbon has no xhigh
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toMatch(/invalid value "xhigh" for config option thought_level/);
    expect(r.host.chosenEffort).toBeUndefined();
  });

  it('a chosen family and level are applied in that order on start (and on resume)', async () => {
    for (const resume of [false, true]) {
      const r = rig({ modelId: 'claude-opus-5-5', effort: 'medium' }, resume);
      if (resume) await r.host.resume('S'); else await r.host.start();
      const set = r.sent().filter((m) => m.method?.startsWith('session/set')).map((m) => m.params);
      expect(set).toEqual([{ sessionId: 'S', configId: 'model', value: 'claude-opus-5-5' }, { sessionId: 'S', configId: 'thought_level', value: 'medium' }]);
      expect(r.configs().at(-1)).toMatchObject({ family: { id: 'claude-opus-5-5' }, level: { value: 'medium' } });
    }
  });

  // Re-review RR2-2 (task 40): after agy refuses the chosen family on a reopen, the chat goes on with agy's own family: a later
  // reopen in the same run (a process restart) does not send the refused family again, and new turns are stamped with agy's.
  it('a family refused on resume is given up for the one agy reports', async () => {
    const r = rig({ modelId: 'gemini-9-nope', effort: 'low' }, true);
    await r.host.resume('S');
    expect(r.events.some((e) => JSON.stringify(e).includes('gemini-9-nope'))).toBe(true); // the refusal is said once
    expect(r.host.familyId).toBe('gemini-4-neon');
    // The process is replaced (as a crash and revive would): the new one is not asked for the refused family again.
    await (r.host as any).discard((r.host as any).client);
    const before = r.sent().filter((m) => m.method === 'session/set_config_option').length;
    await r.host.resume('S');
    const again = r.sent().filter((m) => m.method === 'session/set_config_option').slice(before).map((m) => m.params);
    expect(again.some((p) => p.configId === 'model' && p.value === 'gemini-9-nope')).toBe(false);
    expect((r.host as any).translator.options.model).toBe('gemini-4-neon');
  });

  it('a saved level the family does not offer is skipped, not sent', async () => {
    const r = rig({ modelId: 'gemini-4-carbon', effort: 'xhigh' });
    await r.host.start();
    expect(r.sent().filter((m) => m.method === 'session/set_config_option').map((m) => m.params.configId)).toEqual(['model']);
  });

  it('an agy-pushed config_option_update refreshes the published state', async () => {
    const r = rig();
    await r.host.start();
    await r.host.setEffort('medium');
    await vi.waitFor(() => expect(r.configs().at(-1)!.level?.value).toBe('medium'));
    expect(r.configs().length).toBeGreaterThanOrEqual(2); // identical states are not republished
    const keys = r.configs().map((c) => JSON.stringify(c));
    expect(new Set(keys).size).toBe(keys.length);
  });
});
