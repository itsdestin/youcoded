// Shared helpers for the device-layer tests.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach } from 'vitest';
import { MeshKeyStore, insecureTestSealer } from '../../src/main/mesh/keystore';
import { RosterStore } from '../../src/main/mesh/roster-store';

const made: string[] = [];
/** A throwaway folder, removed after each test. (vitest already points HOME and TMPDIR at a sandbox.) */
export function tmp(prefix = 'mesh-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}
/** Remove every folder `tmp` has made so far, with the snapshots named after them (`<folder>-fsnap-N`). A seeded run calls it after each passing seed: one test holds thousands of seeds, and /tmp is memory. */
export function dropTmp(): void {
  // WHY maxRetries (test-suite-hygiene: temp teardown retries): a service still finishing a write when the folder is removed made a bare rmSync throw ENOTEMPTY into a passing test under heavy load. Windows holds a folder for as long as a git started in it runs, so it waits longer there
  const rm = (p: string): void => fs.rmSync(p, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 30 : 10, retryDelay: 50 });
  // TEMPORARY (BUSYDIAG): who holds the folder on Windows
  const gone = (p: string): void => { try { rm(p); } catch (e) { if (process.platform === 'win32') process.stdout.write(`BUSYDIAG ${String(e)}\n${String(require('node:child_process').execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -match \'git|ssh|sh.exe\' } | ForEach-Object { \'{0} {1} {2} {3}\' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate,$_.CommandLine }"'))}\n`); throw e; } };
  while (made.length) {
    const d = made.pop() as string;
    gone(d);
    if (!fs.existsSync(path.dirname(d))) continue;
    for (const e of fs.readdirSync(path.dirname(d))) if (e.startsWith(`${path.basename(d)}-`)) gone(path.join(path.dirname(d), e));
  }
}
afterEach(dropTmp);

/** All files below a folder, relative, sorted. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out.push(path.relative(dir, f).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

/** A fake of Electron's safeStorage that really transforms the bytes (so "plaintext not on disk" is checkable). */
export function fakeSafeStorage(backend: string | undefined, available = true) {
  const key = Buffer.alloc(32, 0x5a);
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s: string) => Buffer.from(Buffer.from(s, 'utf8').map((b, i) => b ^ key[i % 32])),
    decryptString: (b: Buffer) => Buffer.from(b.map((x, i) => x ^ key[i % 32])).toString('utf8'),
    ...(backend === undefined ? {} : { getSelectedStorageBackend: () => backend }),
  };
}

/** A device list kept in this folder's group file, as a freshly started process would open it. One per folder at a time: two would write over each other. */
export const rosterIn = (dir: string, now?: () => number): RosterStore => new RosterStore(new MeshKeyStore(dir, insecureTestSealer({ testMode: true })), now);
