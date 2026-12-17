// A real AgyManager (real hosts, real client) over the fake agy, with hand-written scripts. One script per process started, in order; the last
// one repeats. Every wait is on an event or vi.waitFor. Scripts use only message shapes seen from the real agy unless a test says otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, vi } from 'vitest';
import { AgyAcpClient } from '../../src/main/agy/acp-client';
import { AgyManager, type AgyManagerDeps, type AgyPublishers } from '../../src/main/agy/manager';
import type { AgyCompactionPhase, AgyHostOptions } from '../../src/main/agy/host';
import type { TranscriptEvent } from '../../src/shared/types';
import { FAKE_AGY } from './agy-acp-harness';

export type Step = { dir: 'in' | 'out'; msg: Record<string, unknown> };
export const out = (method: string, id?: number): Step => ({ dir: 'out', msg: { jsonrpc: '2.0', method, ...(id !== undefined ? { id } : {}) } });
export const res = (id: number, result: unknown = {}): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
export const err = (id: number, code: number, message: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, error: { code, message } } });
export const update = (sessionId: string, u: Record<string, unknown>): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } } });
export const say = (sessionId: string, text: string): Step => update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `m-${text}`, content: { type: 'text', text } });

/** agy's model option as the real one sends it (one family is enough here). */
export const configOptions = (id = 'gemini-4-neon', name = 'Gemini 4 Neon') => [{ id: 'model', currentValue: id, options: [{ value: id, name }] }];
/** The start of every process: initialize, then a new conversation called `sessionId`. The next request has id 3. */
export const opened = (sessionId: string, setup: Record<string, unknown> = {}): Step[] => [out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId, ...setup })];

/** What a screen that shows the model list ends up with: it asks, and where the manager starts agy to find out, waits for that to end. */
export async function modelsWhenKnown(manager: AgyManager) {
  const first = await manager.modelsNow();
  if (!first.probing) return first.data;
  await vi.waitFor(async () => { if ((await manager.savedModels()).probing) throw new Error('still asking'); }, 5000);
  return (await manager.savedModels()).data;
}

export interface AgyRig {
  manager: AgyManager;
  events: TranscriptEvent[];
  sides: Array<Parameters<AgyPublishers['side']>[1]>;
  states: string[];
  compactions: AgyCompactionPhase[];
  clients: AgyAcpClient[];
  /** The lines process `n` was sent. */
  sent(n?: number): Array<Record<string, any>>;
  types(): string[];
}

/** Call once at the top of a test file: owns the temp folder and closes every chat after each test. */
export function agyRigs() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-rig-'));
  const managers: AgyManager[] = [];
  let counter = 0;
  afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.destroyAll())); });
  // WHY retries: a late write from a just-killed child can raise ENOTEMPTY into a passing test (test-suite-hygiene).
  afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const script = (steps: Step[]): string => {
    const file = path.join(tmp, `script-${counter++}.jsonl`);
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    return file;
  };
  /** A script is a list of steps, or the path of a recording. */
  const rig = (scripts: Array<Step[] | string>, deps: Partial<AgyManagerDeps> = {}, publish: Partial<AgyPublishers> = {}, host: Partial<AgyHostOptions> = {}): AgyRig => {
    const files = scripts.map((s) => (typeof s === 'string' ? s : script(s)));
    const events: TranscriptEvent[] = []; const sides: AgyRig['sides'] = []; const states: string[] = []; const compactions: AgyCompactionPhase[] = [];
    const clients: AgyAcpClient[] = []; const logs: string[] = [];
    const manager = new AgyManager({
      publish: { transcript: (_id, e) => events.push(e), hook: () => undefined, side: (_id, u) => sides.push(u), state: (_id, s) => states.push(s), compaction: (_id, p) => compactions.push(p), ...publish },
      resolveCommand: () => process.execPath,
      hostOptions: () => ({
        ...host,
        clientFactory: (options) => {
          const log = path.join(tmp, `sent-${counter++}.jsonl`);
          fs.writeFileSync(log, ''); logs.push(log);
          const client = new AgyAcpClient({ ...options, binaryPath: process.execPath, args: [FAKE_AGY, files[Math.min(clients.length, files.length - 1)]], env: { AGY_FAKE_LOG: log }, closeGraceMs: 5000 });
          clients.push(client);
          return client;
        },
      }),
      ...deps,
    });
    managers.push(manager);
    return { manager, events, sides, states, compactions, clients, types: () => events.map((e) => e.type),
      sent: (n = 0) => fs.readFileSync(logs[n], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
  };
  return { tmp, rig };
}
