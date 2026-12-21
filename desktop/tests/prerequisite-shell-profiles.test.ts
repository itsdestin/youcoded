// Pins: persisting the Node/gh PATH line must not create shell profile files
// that change which file login bash reads, and must still create ~/.zshrc for zsh users.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
import { persistPathToShellProfiles } from '../src/main/prerequisite-installer';

// WHY: persistPathToShellProfiles is a deliberate no-op on Windows (no POSIX shell
// profiles there), so every case below would fail on the Windows CI shard.
describe.skipIf(process.platform === 'win32')('persistPathToShellProfiles', () => {
  let home: string;
  const origShell = process.env.SHELL;
  const origHome = process.env.HOME;
  const has = (n: string) => fs.existsSync(path.join(home, n));
  const read = (n: string) => fs.readFileSync(path.join(home, n), 'utf8');
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ycprof-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env.SHELL = origShell; process.env.HOME = origHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('bash user with only ~/.profile: no .bash_profile/.bashrc/.zshrc created', () => {
    process.env.SHELL = '/bin/bash';
    fs.writeFileSync(path.join(home, '.profile'), 'echo hi\n');
    persistPathToShellProfiles('/x/bin');
    expect(has('.bash_profile')).toBe(false);
    expect(has('.bashrc')).toBe(false);
    // WHY: macOS counts as a zsh machine whatever $SHELL says (zsh is its default),
    // so the app creates ~/.zshrc there on purpose; elsewhere a bash user gets none.
    if (process.platform !== 'darwin') expect(has('.zshrc')).toBe(false);
    expect(read('.profile')).toContain('/x/bin');
  });

  it('bash user with .profile and .zshrc still gets .profile updated', () => {
    process.env.SHELL = '/bin/bash';
    fs.writeFileSync(path.join(home, '.profile'), '');
    fs.writeFileSync(path.join(home, '.zshrc'), '');
    persistPathToShellProfiles('/x/bin');
    expect(read('.profile')).toContain('/x/bin');
  });

  it('empty home, bash: creates ~/.profile only (not .bash_profile)', () => {
    process.env.SHELL = '/bin/bash';
    if (process.platform === 'darwin') return;
    persistPathToShellProfiles('/x/bin');
    expect(has('.bash_profile')).toBe(false);
    expect(read('.profile')).toContain('/x/bin');
  });

  it('only .bash_login: appended there, no .profile created', () => {
    process.env.SHELL = '/bin/bash';
    fs.writeFileSync(path.join(home, '.bash_login'), '');
    persistPathToShellProfiles('/x/bin');
    expect(read('.bash_login')).toContain('/x/bin');
    expect(has('.profile')).toBe(false);
  });

  it('zsh user with empty home: ~/.zshrc is created', () => {
    process.env.SHELL = '/bin/zsh';
    persistPathToShellProfiles('/x/bin');
    expect(read('.zshrc')).toContain('/x/bin');
    expect(has('.bash_profile')).toBe(false);
  });
});
