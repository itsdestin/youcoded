// The hidden history's settings are written by the app, not by `git config` (each was a program start on a first copy). git must read back exactly what was meant.
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { GitTransport } from '../../../src/main/sync-spaces/git-transport';

const made: string[] = [];
afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

describe('a new hidden history', () => {
  it.each(['Desk', 'a "quoted" \\ name # ; [core]', 'two\nlines'])('keeps the device name "%s" as a name, and names no folder', async (name) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-')); made.push(root);
    await new GitTransport({ deviceName: name, neverPush: true }).init({ id: 'project:p', kind: 'project', root });
    const get = (key: string): string => execFileSync('git', ['config', '--file', path.join(root, '.youcoded', 'sync.git', 'config'), '--get', key], { encoding: 'utf8' }).trim();
    expect(get('user.name')).toBe(`YouCoded Sync (${name.replace('\n', ' ')})`);
    expect(get('user.email')).toBe('sync@youcoded.local');
    expect(get('core.autocrlf')).toBe('false');
    expect(() => get('core.worktree')).toThrow();
  });

  it('a history whose settings were never written gets them at the next start', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-')); made.push(root);
    const gd = path.join(root, '.youcoded', 'sync.git');
    execFileSync('git', ['init', '-q', '--bare', gd]); execFileSync('git', ['config', '--file', path.join(gd, 'config'), 'core.bare', 'false']);
    await new GitTransport({ deviceName: 'Desk', neverPush: true }).init({ id: 'project:p', kind: 'project', root });
    expect(execFileSync('git', ['config', '--file', path.join(gd, 'config'), '--get', 'user.name'], { encoding: 'utf8' }).trim()).toBe('YouCoded Sync (Desk)');
  });
});
