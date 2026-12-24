// The script the administrator runs for a package update, run here as an ordinary user with a fake package
// manager. Nothing asks for or uses administrator rights.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { ROOT_INSTALL_SCRIPT } from '../src/main/update-installer';

describe.skipIf(process.platform !== 'linux')('ROOT_INSTALL_SCRIPT', () => {
  let dir: string, pkg: string, pm: string, seen: string, staging: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-root-install-'));
    pkg = path.join(dir, 'You Coded-1.3.0.pacman');
    pm = path.join(dir, 'fake-pm');
    seen = path.join(dir, 'seen');
    staging = path.join(dir, 'staging');
    fs.mkdirSync(staging);
    fs.writeFileSync(pkg, 'the checked build');
    fs.writeFileSync(pm, `#!/bin/sh\nprintf '%s\\n' "$2" > '${seen}'\ncat "$2" >> '${seen}'\n`, { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const run = (sum: string) => spawnSync('/bin/sh', ['-c', ROOT_INSTALL_SCRIPT, 'sh', staging, pkg, sum, pm, '-U'], { encoding: 'utf8' });

  it('installs a private copy of the checked file under the same name, then removes it', () => {
    expect(run(sha('the checked build')).status).toBe(0);
    const [installed, content] = fs.readFileSync(seen, 'utf8').split('\n');
    expect(installed.startsWith(`${staging}/youcoded-update.`)).toBe(true);
    expect(path.basename(installed)).toBe('You Coded-1.3.0.pacman');
    expect(content).toBe('the checked build');
    expect(fs.readdirSync(staging)).toEqual([]);
  });

  it('runs no package manager when the file was swapped after the check', () => {
    const sum = sha('the checked build');
    fs.writeFileSync(pkg, 'something else');
    const r = run(sum);
    expect(r.status).toBe(65);
    expect(r.stderr).toContain('changed after it was checked');
    expect(fs.existsSync(seen)).toBe(false);
    expect(fs.readdirSync(staging)).toEqual([]);
  });

  it('passes a package manager failure through', () => {
    fs.writeFileSync(pm, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    expect(run(sha('the checked build')).status).toBe(3);
  });
});
