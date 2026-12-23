// desktop/tests/prerequisite-installer-pins.test.ts
// Pins the Windows-spawn invariants in prerequisite-installer.ts that previously
// had no unit guard (see .claude/rules/prereq-installer.md — "Guard: none — candidate").
import { describe, it, expect } from 'vitest';
import {
  shouldUseShell,
  getRegPath,
  getPowerShellPath,
  buildRefreshedPath,
} from '../src/main/prerequisite-installer';

// runCommand uses `shell: true` ONLY for Windows .cmd/.bat shims (the CVE-2024-27980 EINVAL
// mitigation); .exe and bare paths stay shell:false to keep the no-injection guarantee.
describe('shouldUseShell (runCommand shell-flag decision)', () => {
  it('uses shell for .cmd/.bat on win32 (case-insensitive)', () => {
    expect(shouldUseShell('C:\\Program Files\\nodejs\\npm.cmd', 'win32')).toBe(true);
    expect(shouldUseShell('npm.CMD', 'win32')).toBe(true);
    expect(shouldUseShell('foo.bat', 'win32')).toBe(true);
  });

  it('does NOT use shell for .exe or bare commands on win32', () => {
    expect(shouldUseShell('C:\\Windows\\System32\\reg.exe', 'win32')).toBe(false);
    expect(shouldUseShell('claude.exe', 'win32')).toBe(false);
    expect(shouldUseShell('git', 'win32')).toBe(false);
  });

  it('never uses shell off Windows, even for .cmd/.bat', () => {
    expect(shouldUseShell('npm.cmd', 'darwin')).toBe(false);
    expect(shouldUseShell('foo.bat', 'linux')).toBe(false);
  });
});

// getRegPath() is QUOTED (interpolated into a cmd.exe string); getPowerShellPath() is UNQUOTED (an
// execFile path with shell:false, where quotes become part of the filename). Only Windows resolves real
// absolute paths.
describe.runIf(process.platform === 'win32')('reg/powershell path quoting asymmetry', () => {
  it('getRegPath() is quoted and points at reg.exe', () => {
    const reg = getRegPath();
    expect(reg.startsWith('"')).toBe(true);
    expect(reg.endsWith('"')).toBe(true);
    expect(reg.endsWith('reg.exe"')).toBe(true);
  });

  it('getPowerShellPath() is UNQUOTED and points at powershell.exe', () => {
    const ps = getPowerShellPath();
    expect(ps.includes('"')).toBe(false);
    expect(ps.endsWith('powershell.exe')).toBe(true);
  });
});

// refreshPath() must expand the registry's %VARS% and keep the app's other PATH entries: Windows'
// PATH search ignores unexpanded ones, which hides winget right after it installs Node.
describe('buildRefreshedPath (Windows PATH rebuilt from the registry)', () => {
  const env = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Ann' };

  it('expands %VARS% so System32 and WindowsApps (winget) stay findable', () => {
    const out = buildRefreshedPath(
      '%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps',
      '%SystemRoot%\\system32;C:\\Program Files\\nodejs\\',
      '',
      env,
    ).split(';');
    expect(out).toEqual([
      'C:\\Users\\Ann\\AppData\\Local\\Microsoft\\WindowsApps',
      'C:\\Windows\\system32',
      'C:\\Program Files\\nodejs\\',
    ]);
  });

  it('looks names up case-insensitively and leaves unknown names as written', () => {
    expect(buildRefreshedPath('%systemroot%\\x;%NOPE%\\y', '', '', env)).toBe('C:\\Windows\\x;%NOPE%\\y');
  });

  it('keeps launch-time entries the registry lacks, after the registry ones, without duplicates', () => {
    const out = buildRefreshedPath(
      'C:\\Program Files\\Git\\cmd',
      '%SystemRoot%\\system32',
      'C:\\WINDOWS\\System32\\;C:\\Users\\Ann\\.local\\bin;;',
      env,
    ).split(';');
    expect(out).toEqual([
      'C:\\Program Files\\Git\\cmd',
      'C:\\Windows\\system32',
      'C:\\Users\\Ann\\.local\\bin',
    ]);
  });
});

// Security audit SC-7: the gh archive is checked against pinned SHA-256 values
// before it is unpacked. The table must cover every asset the installer can ask for.
describe('GitHub CLI archive pins', () => {
  it('has a 64-hex SHA-256 for every platform/arch asset at the pinned version', async () => {
    const { GH_ARCHIVE_SHA256 } = await import('../src/main/prerequisite-installer');
    const src = (await import('node:fs')).readFileSync(
      new URL('../src/main/prerequisite-installer.ts', import.meta.url), 'utf8');
    const ver = /const GH_VERSION = '([^']+)'/.exec(src)![1];
    const wanted = [
      `gh_${ver}_linux_amd64.tar.gz`, `gh_${ver}_linux_arm64.tar.gz`,
      `gh_${ver}_macOS_amd64.zip`, `gh_${ver}_macOS_arm64.zip`,
    ];
    for (const name of wanted) expect(GH_ARCHIVE_SHA256[name]).toMatch(/^[0-9a-f]{64}$/);
  });
});
