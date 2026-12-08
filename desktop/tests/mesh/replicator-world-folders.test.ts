// Two test worlds running at the same time must never share a place to keep backups.
// WHY: tests keep a device's backup beside its folder (`join(dirs.A, '..', 'bk-x')`). When every device folder sat directly in the shared temp folder, two copies of one test file
// running in parallel wrote and restored the SAME backup path, so one world restored another world's announcements and failed with "unknown version" (seen only in parallel runs).
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { repWorld, type World } from './replicator-world';

let a: World | null = null; let b: World | null = null;
afterEach(async () => { await a?.stopAll(); await b?.stopAll(); a?.cleanup(); b?.cleanup(); a = null; b = null; });

describe('replicator test worlds', () => {
  it('two worlds alive at once keep their devices, and so their backups beside them, in different folders', async () => {
    a = await repWorld(['A', 'B']); b = await repWorld(['A', 'B']);
    const beside = (w: World): string => path.resolve(w.dirs.A, '..');
    expect(beside(a)).not.toBe(beside(b));
    expect(path.resolve(a.dirs.B, '..')).toBe(beside(a)); // one world's devices share their folder, so a test can keep its backups there
  });
});
