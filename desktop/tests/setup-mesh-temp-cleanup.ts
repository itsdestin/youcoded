// Per-test-file cleanup of the temp folders the Mesh tests make (vitest `setupFiles`; inert for every file outside a `mesh` folder).
//
// WHY THIS FILE EXISTS: a sweep of /tmp found about 280,000 leftover `rep-*` folders (replicator test worlds and their `-fsnap-N` / `-wsnap-N` / `-empty` snapshots) and about 23,000 `combine-kit-*`; /tmp
// (RAM-backed here) hit 100% and later runs failed with "no space left on device" that read as product bugs. Each test helper cleaned up its own folders on the happy path, but a folder named by adding a
// suffix to another (`<world folder>-fsnap-3`), a folder made by a direct `mkdtempSync`, or a run that failed or was stopped half way was left behind.
//
// HOW: every `fs.mkdtempSync` made while a mesh test file runs is recorded; when the file ends, pass or fail, each recorded folder AND every sibling whose name continues it with a `-` (the snapshot
// naming above) is removed. A sibling can only be this file's own: the recorded name carries a random six-character part no other file shares. Removal retries (a killed simulated device on Windows can
// still hold a handle for a moment). `fs.promises.mkdtemp` users (the store test kit, the file merger) already remove their own folders.
// Guard: tests/mesh/temp-cleanup.test.ts (runs representative files and counts what they leave).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect } from 'vitest';

const tracked = new Set<string>();
const inMesh = (): boolean => /[\\/]mesh[\\/]/.test(expect.getState().testPath ?? '');

if (inMesh()) {
  const orig = fs.mkdtempSync;
  // (a plain function with the same shape: the callers pass a prefix path and read the folder name back)
  (fs as { mkdtempSync: unknown }).mkdtempSync = ((prefix: string, ...rest: unknown[]) => {
    const made = (orig as (p: string, ...r: unknown[]) => string)(prefix, ...rest);
    tracked.add(path.resolve(made));
    return made;
  }) as typeof fs.mkdtempSync;
  afterAll(() => {
    (fs as { mkdtempSync: unknown }).mkdtempSync = orig;
    if (tracked.size === 0) return;
    const names = new Map<string, string[]>();                                    // parent folder -> recorded base names
    for (const d of tracked) { const parent = path.dirname(d); names.set(parent, [...(names.get(parent) ?? []), path.basename(d)]); }
    for (const [parent, bases] of names) {
      let entries: string[] = [];
      try { entries = fs.readdirSync(parent); } catch { /* benign (test cleanup): the parent is already gone */ }
      for (const e of entries) if (bases.some((b) => e === b || e.startsWith(`${b}-`))) fs.rmSync(path.join(parent, e), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    tracked.clear();
  });
}
