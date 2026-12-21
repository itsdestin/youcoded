import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyOrphanGroups } from '../src/main/agy/orphan-groups';
import { FAKE_AGY, fixturePath } from './helpers/agy-acp-harness';

// The crash backstop for agy's tool children, driven with real process groups (POSIX only: Windows has no groups).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-orphans-'));
let n = 0;
const dirOf = () => path.join(tmp, `g${n++}`);
const spawned: number[] = [];
afterEach(() => { for (const pid of spawned.splice(0)) { try { process.kill(-pid, 'SIGKILL'); } catch { /* benign: already gone */ } } });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const alive = (pid: number, target = pid): boolean => { try { process.kill(target, 0); return true; } catch { return false; } };
const run = describe.skipIf(process.platform === 'win32');

/** A detached group leader that starts one tool child in its group and reports that child's pid on stdout. */
async function leaderWithTool(): Promise<{ leader: number; tool: number }> {
  const code = "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)";
  const child = spawn(process.execPath, ['-e', code], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  spawned.push(child.pid!);
  const tool = await new Promise<number>((resolve) => child.stdout!.once('data', (d: Buffer) => resolve(Number(d.toString().trim()))));
  return { leader: child.pid!, tool };
}

run('AgyOrphanGroups', () => {
  it('kills the tool children left in a group whose leader is gone, then forgets the file', async () => {
    const groups = new AgyOrphanGroups(dirOf());
    const { leader, tool } = await leaderWithTool();
    await groups.record(leader);
    process.kill(leader, 'SIGKILL'); // the crash: only the leader goes
    await vi.waitFor(() => expect(alive(leader)).toBe(false));
    expect(alive(tool)).toBe(true);
    expect(await groups.sweepStale()).toEqual([leader]);
    await vi.waitFor(() => expect(alive(tool)).toBe(false));
    expect(fs.readdirSync((groups as unknown as { dir: string }).dir)).toEqual([]);
  });

  it('leaves a live process that reads as another instance\'s agy alone, and keeps its file', async () => {
    const groups = new AgyOrphanGroups(dirOf(), async () => '/usr/bin/agy acp');
    const { leader, tool } = await leaderWithTool();
    await groups.record(leader);
    expect(await groups.sweepStale()).toEqual([]);
    expect(alive(leader) && alive(tool)).toBe(true);
    expect(fs.readdirSync((groups as unknown as { dir: string }).dir)).toEqual([String(leader)]);
  });

  it('never signals a live process that is not agy (a reused pid); it only drops the stale file', async () => {
    const groups = new AgyOrphanGroups(dirOf(), async () => 'firefox --new-tab');
    const { leader, tool } = await leaderWithTool();
    await groups.record(leader);
    expect(await groups.sweepStale()).toEqual([]);
    expect(alive(leader) && alive(tool)).toBe(true);
    expect(fs.readdirSync((groups as unknown as { dir: string }).dir)).toEqual([]);
  });

  it('ignores files that are not group ids and groups that no longer exist', async () => {
    const dir = dirOf();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    fs.writeFileSync(path.join(dir, '1'), 'x'); // init's group: never touched
    fs.writeFileSync(path.join(dir, '4194000'), 'x'); // no such group
    const kill = vi.spyOn(process, 'kill');
    try {
      expect(await new AgyOrphanGroups(dir).sweepStale()).toEqual([]);
      expect(kill.mock.calls.some(([, signal]) => signal === 'SIGKILL')).toBe(false);
    } finally { kill.mockRestore(); }
    expect(fs.readdirSync(dir).sort()).toEqual(['1', 'notes.txt']);
  });

  it('is written when the client spawns and removed when it closes cleanly', async () => {
    const dir = dirOf();
    const groups = new AgyOrphanGroups(dir);
    const client = new AgyAcpClient({ binaryPath: process.execPath, args: [FAKE_AGY, fixturePath('s1')], cwd: tmp, groups, closeGraceMs: 5000 });
    const pid = (client as unknown as { child: { pid: number } }).child.pid;
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual([String(pid)]));
    await client.initialize();
    await client.close();
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual([]));
  });
});
