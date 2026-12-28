// A measurement, not a check: how long the steps behind sync take on this computer. Lines start with "SPEED". Runs on Windows, or with MESH_SPEED=1.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { FilesWorld } from './files/world';
import { tmp } from './helpers';
import { V, openWith, tmpRoot } from './support/store/testkit';

const say = (s: string): void => { process.stdout.write(`SPEED ${s}\n`); };
const timed = async (f: () => unknown): Promise<number> => { const t = performance.now(); await f(); return performance.now() - t; };
const median = (a: number[]): number => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const ms = (n: number): string => `${n.toFixed(1)} ms`;

describe.skipIf(process.platform !== 'win32' && !process.env.MESH_SPEED)('speed', () => {
  it('one git start, through the program on PATH and through the real one', async () => {
    const dir = tmp('speed-git-');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    // Git for Windows: the `git` on PATH is a small launcher; the real program sits beside the helpers it names here
    const exec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    const real = path.resolve(exec, '..', '..', 'bin', process.platform === 'win32' ? 'git.exe' : 'git');
    for (const [what, file] of [['on PATH', 'git'], [`direct ${real}`, real]] as const) {
      if (file !== 'git' && !fs.existsSync(file)) { say(`git start ${what}: not there`); continue; }
      const times: number[] = [];
      for (let i = 0; i < 40; i++) times.push(await timed(() => execFileSync(file, ['rev-parse', '--git-dir'], { cwd: dir })));
      say(`git start ${what}: median ${ms(median(times))}`);
    }
  }, 300_000);

  it('a project of 200 files: unchanged, and one saved file', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    for (let i = 0; i < 200; i++) w.write('A', `d${i % 10}/f${i}.txt`, `${i}\n`);
    say(`first copy of 200 files to a second device: ${ms(await timed(() => w.quiesce()))}`);
    const idle: number[] = [];
    for (let i = 0; i < 5; i++) idle.push(await timed(() => w.devs.get('A')!.project.pump()));
    say(`unchanged project, one round on one device: median ${ms(median(idle))}`);
    const saved: number[] = [];
    for (let i = 0; i < 3; i++) { w.write('A', 'd1/f1.txt', `changed ${i}\n`); saved.push(await timed(() => w.quiesce())); }
    say(`one saved file until both devices agree (both devices' work, one after the other): median ${ms(median(saved))}`);
    expect(w.read('B', 'd1/f1.txt')).toBe('changed 2\n');
  }, 900_000);

  it('one chat line saved to disk', async () => {
    const t = await tmpRoot('speed-store-');
    const store = await openWith(t.dir);
    const times: number[] = []; let at = 0;
    for (let i = 0; i < 40; i++) {
      const line = Buffer.from(`${JSON.stringify({ type: 'user', sessionId: 'x', message: { role: 'user', content: `line ${i}` } })}\n`);
      times.push(await timed(async () => { expect(await store.append(V(1), 0, at, [line])).toBe('ok'); }));
      at++;
    }
    say(`one chat line saved: median ${ms(median(times))}`);
    await store.close(); await t.cleanup();
  }, 300_000);
});
