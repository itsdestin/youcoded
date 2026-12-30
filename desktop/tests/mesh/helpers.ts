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
  const gone = (p: string): void => fs.rmSync(p, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 30 : 10, retryDelay: 50 });
  while (made.length) {
    const d = made.pop() as string;
    gone(d);
    if (!fs.existsSync(path.dirname(d))) continue;
    for (const e of fs.readdirSync(path.dirname(d))) if (e.startsWith(`${path.basename(d)}-`)) gone(path.join(path.dirname(d), e));
  }
}
// WHY not dropTmp alone: Windows refuses to remove a folder while a git started in it still runs (seconds after a stop at most), and dropTmp waits without letting this process feed or drain that git,
// so it would never end. Every test folder is removed here first, waiting with await, and fails if it is still held after 10 s
afterEach(async () => {
  for (const d of made) {
    for (const start = Date.now(); ;) {
      try { await fs.promises.rm(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); break; } catch (e) {
        if (Date.now() - start > 10_000) throw e;
        await new Promise((r) => setTimeout(r, 100));   // settle: asked again
      }
    }
  }
  dropTmp();
}, 60_000);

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
