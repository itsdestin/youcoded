// A stop that lands while the super-host is still starting ends in a clean exit 0, exactly like a broken build that quits by itself. The note written on the signal is
// what tells the start script which one it was (VM test: stop/start in quick succession was counted as a failed start).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { noteWhenAskedToStop } from '../../src/main/headless/superhost-appimage';

const fake = () => Object.assign(new EventEmitter(), { pid: 4242, kill: vi.fn() });
const dir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sh-stop-')), 'app');

describe('being asked to stop', () => {
  it('writes the note the start script reads, and leaves the stopping to whoever else is listening', () => {
    const p = fake(); const appDir = dir(); const own = vi.fn();
    noteWhenAskedToStop(appDir, p);
    p.on('SIGTERM', own);
    p.emit('SIGTERM', 'SIGTERM');
    expect(fs.existsSync(`${appDir}.stopping`)).toBe(true);
    // never the "it is up" note: a stop during start-up must not make an unproven build look proven
    expect(fs.existsSync(`${appDir}.ready`)).toBe(false);
    expect(own).toHaveBeenCalled();
    expect(p.kill).not.toHaveBeenCalled();
  });
  it('still ends when the signal arrives before anything else is listening', () => {
    const p = fake();
    noteWhenAskedToStop(dir(), p);
    p.emit('SIGINT', 'SIGINT');
    expect(p.kill).toHaveBeenCalledWith(4242, 'SIGINT');
  });
});
