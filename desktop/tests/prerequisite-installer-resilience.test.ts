import { describe, it, expect } from 'vitest';
import { isFileLockError, isSpawnEnoent } from '../src/main/prerequisite-installer';

// File-lock detection for installClaude's retry loop, using real shapes: Windows sharing violations
// as Anthropic's bootstrap reports them, and Node's EBUSY.
describe('isFileLockError', () => {
  it('matches the real bootstrap sharing-violation message', () => {
    const msg =
      "Failed to download binary: The process cannot access the file " +
      "'C:\\Users\\Conno\\.claude\\downloads\\claude-2.1.158-win32-x64.exe' " +
      'because it is being used by another process.';
    expect(isFileLockError(msg)).toBe(true);
  });

  it('matches assorted lock phrasings (case-insensitive)', () => {
    expect(isFileLockError('being used by another process')).toBe(true);
    expect(isFileLockError('cannot access the file')).toBe(true);
    expect(isFileLockError('Sharing violation on path X')).toBe(true);
    expect(isFileLockError('lock violation')).toBe(true);
    expect(isFileLockError('Error: EBUSY: resource busy or locked')).toBe(true);
    expect(isFileLockError('ERROR_SHARING_VIOLATION')).toBe(true);
  });

  it('does NOT match unrelated install failures', () => {
    expect(isFileLockError('spawn powershell.exe ENOENT')).toBe(false);
    expect(isFileLockError('HTTP 404 downloading claude.exe')).toBe(false);
    expect(isFileLockError('Neither curl nor wget is installed.')).toBe(false);
    expect(isFileLockError('')).toBe(false);
  });
});

// A missing executable has the STRING code 'ENOENT'; a child that ran and failed has a NUMERIC exit
// code in the same field. A failing script keeps its stderr, a missing `bash` says bash was not found.
describe('isSpawnEnoent', () => {
  it('matches a real spawn-ENOENT error shape', () => {
    // Shape Node produces when the executable does not exist on PATH.
    const err = Object.assign(new Error('spawn bash ENOENT'), {
      code: 'ENOENT',
      errno: -4058,
      syscall: 'spawn bash',
      path: 'bash',
    });
    expect(isSpawnEnoent(err)).toBe(true);
  });

  it('does NOT match a child that ran and exited non-zero (numeric code)', () => {
    // execFile puts the numeric exit code on `code` for a launched child.
    const err = Object.assign(new Error('Command failed: bash -c ...'), {
      code: 1,
      killed: false,
      signal: null,
    });
    expect(isSpawnEnoent(err)).toBe(false);
  });

  it('does NOT match non-error values', () => {
    expect(isSpawnEnoent(undefined)).toBe(false);
    expect(isSpawnEnoent(null)).toBe(false);
    expect(isSpawnEnoent(new Error('plain error'))).toBe(false);
    expect(isSpawnEnoent('spawn bash ENOENT')).toBe(false);
  });
});
