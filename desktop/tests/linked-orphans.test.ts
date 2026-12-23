// The crash backstop for outside agents: what a hand-off left running is ended at the next launch, and nothing else is.
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LinkedOrphans } from '../src/main/acp/linked-orphans';
import { isAlive } from '../src/main/agy/helpers';

const children: ChildProcess[] = [];
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-orphans-')); dirs.push(d); return d; };
/** A program that leads its own group, as a hand-off's does. */
const leader = () => {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  children.push(c);
  return c.pid!;
};
/** A pid that certainly has no process: one that has already exited. */
const deadPid = () => new Promise<number>((resolve) => { const c = spawn(process.execPath, ['-e', '']); c.once('exit', () => resolve(c.pid!)); });
const gone = (pid: number) => new Promise<void>((resolve) => { const c = children.find((x) => x.pid === pid)!; if (c.exitCode !== null || c.signalCode) resolve(); else c.once('exit', () => resolve()); });

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && !c.signalCode) c.kill('SIGKILL');
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

describe.skipIf(process.platform === 'win32')('outside agents left running after a crash', () => {
  it('ends an agent whose app is gone', async () => {
    const dir = tmp();
    const pid = leader();
    await new LinkedOrphans(dir, { appPid: await deadPid() }).record(pid);
    expect(await new LinkedOrphans(dir).sweepStale()).toEqual([pid]);
    await gone(pid);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('leaves the agent of an app that is still running', async () => {
    const dir = tmp();
    const pid = leader();
    await new LinkedOrphans(dir).record(pid); // this process: alive
    expect(await new LinkedOrphans(dir, { appPid: 1 }).sweepStale()).toEqual([]);
    expect(isAlive(pid)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([String(pid)]);
  });

  it('never signals a different program that has since taken the number', async () => {
    const dir = tmp();
    const pid = leader();
    const app = await deadPid();
    await new LinkedOrphans(dir, { appPid: app, startOf: async () => 'an earlier start' }).record(pid);
    expect(await new LinkedOrphans(dir).sweepStale()).toEqual([]);
    expect(isAlive(pid)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('never signals on a note written before the computer started', async () => {
    const dir = tmp();
    const pid = leader();
    await new LinkedOrphans(dir, { appPid: await deadPid(), now: () => Date.now() - os.uptime() * 1000 - 3_600_000 }).record(pid);
    expect(await new LinkedOrphans(dir).sweepStale()).toEqual([]);
    expect(isAlive(pid)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
