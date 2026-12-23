// A page's helper program is started in its own process group and its time limit lives in the app, so one still
// running when YouCoded quits would run on with no limit. Every quit route has to stop the pages service.
import { describe, it, expect, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PageProgramRunner } from '../src/main/pages/page-program';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const src = (file: string) => readFileSync(path.join(__dirname, '..', 'src', 'main', file), 'utf8');

describe('page programs at quit', () => {
  it.skipIf(process.platform === 'win32')('stopping everything ends the program and what it started, and starts no more', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'page-quit-'));
    try {
      await fs.writeFile(path.join(dir, 'run.sh'), 'sleep 30 &\necho $! > child.pid\nwait\n');
      const runner = new PageProgramRunner();
      const running = runner.run('personal:a', 'window:1', dir, 'run.sh', '');
      const child = await vi.waitFor(async () => {
        const n = Number(await fs.readFile(path.join(dir, 'child.pid'), 'utf8'));
        expect(n).toBeGreaterThan(0);
        return n;
      });
      runner.stopAll();
      expect(await running).toMatchObject({ ok: false, reason: expect.stringContaining('YouCoded closed') });
      await vi.waitFor(() => expect(alive(child)).toBe(false));
      // A page still on screen during the few seconds of quitting must not leave a new one behind.
      expect(await runner.run('personal:a', 'window:1', dir, 'run.sh', '')).toMatchObject({ ok: false });
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });

  it('the app and the Android backend both stop the pages service when they close', () => {
    expect(src('main.ts').split('async function runShutdown')[1]?.split('\n}\n')[0]).toContain('getPagesService()?.stop()');
    expect(src('headless/headless-boot.ts').split('stop: async () => {')[1]).toContain('getPagesService()?.stop()');
  });
});
