// The assistant's command-output files must not grow without bound, and
// BashOutput must keep reporting new output after a background log is full.
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ShellRegistry } from '../src/main/harness/shell-registry';
import { writeSpillCapped, isSpillCapped, SPILL_CAP_MARKER, SPILL_MAX_BYTES } from '../src/main/harness/tools/spill-paths';

const posix = process.platform !== 'win32';

describe('writeSpillCapped', () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  it('stops at the cap, writes one marker, and drops everything after', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-cap-'));
    const f = path.join(dir, 'a.txt');
    const s = fs.createWriteStream(f);
    expect(writeSpillCapped(s, 'x'.repeat(600), undefined, 1000)).toBe('written');
    expect(writeSpillCapped(s, 'y'.repeat(600), undefined, 1000)).toBe('marker');
    expect(isSpillCapped(s)).toBe(true);
    expect(writeSpillCapped(s, 'z', undefined, 1000)).toBe('dropped');
    await new Promise<void>((r) => s.end(r));
    expect(fs.readFileSync(f, 'utf8')).toBe('x'.repeat(600) + SPILL_CAP_MARKER);
  });
  it('refuses when too much is queued in memory behind a slow disk', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-cap-'));
    const s = fs.createWriteStream(path.join(dir, 'b.txt'));
    s.write('q'.repeat(5000)); // queued, not yet flushed
    expect(writeSpillCapped(s, 'more', undefined, 1_000_000, 100)).toBe('marker');
    await new Promise<void>((r) => s.end(r));
  });
});

describe.skipIf(!posix)('background log past the cap', () => {
  let reg: ShellRegistry; let dir: string;
  afterEach(async () => { await reg.killAll('app-quit', { graceMs: 0 }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });
  it('file stays bounded and BashOutput still reports output printed after the cap', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-cap-'));
    reg = new ShellRegistry(`t-${path.basename(dir)}`);
    const cmd = `yes abcdefghijklmnopqrstuvwxyz | head -c ${SPILL_MAX_BYTES + 5_000_000}; echo; sleep 1; echo LATE-LINE-1; sleep 30`;
    const r = reg.start({ toolUseId: 'tu', command: cmd, cwd: dir, shellCmd: '/bin/bash', shellArgs: ['-c'], env: { ...process.env } });
    if (!r.ok) throw new Error('start failed');
    await new Promise<void>((res, rej) => {
      const t0 = Date.now();
      const tick = () => (r.run.tail.some((l) => l.includes('LATE-LINE-1')) ? res() : Date.now() - t0 > 30_000 ? rej(new Error('timeout')) : setTimeout(tick, 50));
      tick();
    });
    await reg.read(r.run.shellId); // drain what the file holds
    expect(fs.statSync(r.run.logPath).size).toBeLessThanOrEqual(SPILL_MAX_BYTES + SPILL_CAP_MARKER.length);
    expect(fs.readFileSync(r.run.logPath, 'utf8').includes(SPILL_CAP_MARKER)).toBe(true);
    // Output printed AFTER the cap must still reach BashOutput.
    r.run.child.stdout?.emit('data', Buffer.from('LATE-LINE-2\n'));
    const later = await reg.read(r.run.shellId);
    expect(later!.text).toContain('LATE-LINE-2');
  }, 90_000);
});
