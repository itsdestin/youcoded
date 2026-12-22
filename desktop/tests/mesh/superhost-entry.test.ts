// `<app> --super-host ...` must hold the terminal: with no display, the app process dies on its own a moment after loading, so it may not return to Electron at all.
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => { vi.resetModules(); vi.restoreAllMocks(); vi.doUnmock('child_process'); });

async function enter(result: { status: number | null; signal?: NodeJS.Signals | null; error?: Error }) {
  const spawnSync = vi.fn(() => ({ signal: null, ...result }));
  vi.doMock('child_process', () => ({ spawnSync, default: { spawnSync } }));
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const argv = process.argv; process.argv = ['/x/youcoded', '--no-sandbox', '--super-host', 'status'];
  try { await import('../../src/main/headless/superhost-entry'); } finally { process.argv = argv; }
  return { spawnSync, exit };
}

describe('the --super-host entry', () => {
  it('runs the command line as plain Node on this terminal, waits for it inside the first load, and exits with its code', async () => {
    const { spawnSync, exit } = await enter({ status: 1 });
    const [bin, args, opts] = spawnSync.mock.calls[0] as unknown as [string, string[], { stdio: string; env: NodeJS.ProcessEnv }];
    expect(bin).toBe(process.execPath);
    expect(args[0]).toMatch(/superhost-main\.js$/);
    expect(args.slice(1)).toEqual(['status']);
    expect(opts.stdio).toBe('inherit');
    expect(opts.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(exit).toHaveBeenCalledWith(1);      // already exited by the time the import returns
  });
  it('a clean command exits 0, a signal or a failure to start never does', async () => {
    expect((await enter({ status: 0 })).exit).toHaveBeenCalledWith(0);
    vi.resetModules();
    expect((await enter({ status: null, signal: 'SIGINT' })).exit).toHaveBeenCalledWith(130);
    vi.resetModules();
    expect((await enter({ status: null, error: new Error('nope') })).exit).toHaveBeenCalledWith(1);
  });
});
