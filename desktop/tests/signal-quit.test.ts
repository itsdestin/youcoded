import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installSignalQuit } from '../src/main/signal-quit';

// A logout or shutdown signals every process of the app at once. Chromium takes these signals over while the app
// starts and turns them into an ordinary quit, which may stop to ask about unsaved files (nobody can answer) and may
// install a downloaded update (into a machine that is going down). The app takes them back.
function rig() {
  const calls: string[] = [];
  const proc = new EventEmitter();
  let ready!: () => void;
  let saved!: () => void;


  installSignalQuit({
    app: {
      commandLine: { appendSwitch: (s: string) => calls.push(s), removeSwitch: () => {} },
      exit: (c: number) => calls.push(`exit ${c}`),
      whenReady: () => new Promise<void>((r) => { ready = r; }),
    },
    shutdown: () => { calls.push('shutdown'); return new Promise<void>((r) => { saved = r; }); },
    proc,
  });
  return { calls, proc, ready: async () => { ready(); await new Promise((r) => setImmediate(r)); }, saved: async () => { saved(); await new Promise((r) => setImmediate(r)); } };
}

describe('quitting on a stop signal', () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    it(`${signal}: lifts Chromium's GPU crash limit, saves, then exits without a quit`, async () => {
      const r = rig();
      await r.ready();
      r.proc.emit(signal);
      expect(r.calls).toEqual(['disable-gpu-process-crash-limit', 'shutdown']);
      await r.saved();
      expect(r.calls.at(-1)).toBe('exit 0');
    });
  }

  it('registers again once the app is ready, keeping other listeners and adding no duplicate', async () => {
    const r = rig();
    let other = 0;
    r.proc.on('SIGTERM', () => { other += 1; });
    const added: string[] = [];
    r.proc.on('newListener', (name: string) => added.push(name));
    await r.ready();
    expect(added.filter((n) => n === 'SIGTERM')).toHaveLength(2);
    expect(r.proc.listenerCount('SIGTERM')).toBe(2);
    r.proc.emit('SIGTERM');
    expect(other).toBe(1);
  });

  it('is what main.ts uses', () => {
    const main = readFileSync(join(__dirname, '../src/main/main.ts'), 'utf8');
    expect(main).toMatch(/installSignalQuit\(\{ app, shutdown: shutdownApp \}\)/);
    expect(main).not.toMatch(/process\.on\(signal/);
  });
});
