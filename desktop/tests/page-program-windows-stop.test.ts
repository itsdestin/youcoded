// On Windows, stopping a page's program must stop everything it started: killing only the first process leaves its
// children running (and holding the output open, so the page's call never returns).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const spawned: Array<{ cmd: string; args: string[] }> = [];
vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>();
  const fake = (cmd: string, args: string[]) => {
    spawned.push({ cmd, args });
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    child.pid = 4242; child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { end: () => {} });
    child.kill = vi.fn();
    return child;
  };
  return { ...actual, default: { ...actual, spawn: fake }, spawn: fake };
});

const real = process.platform;
afterEach(() => { Object.defineProperty(process, 'platform', { value: real }); });

describe('stopping a page program on Windows', () => {
  it('takes the whole tree down', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { PageProgramRunner } = await import('../src/main/pages/page-program');
    const runner = new PageProgramRunner();
    void runner.run('p', 'window:1', '/tmp', 'a.mjs', '');
    runner.stopPage('p');
    expect(spawned.map((s) => s.cmd)).toContain('taskkill');
    expect(spawned.find((s) => s.cmd === 'taskkill')!.args).toEqual(['/PID', '4242', '/T', '/F']);
  });
});
