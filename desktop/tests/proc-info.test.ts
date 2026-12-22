// /proc/<sudoPid>/exe is unreadable (EACCES) for a setuid-root process even with a matching real uid,
// so this runs the real ProcReader on pid 1 to show which reads the askpass parent check can rely on.
import { describe, it, expect } from 'vitest';
import { createProcReader } from '../src/main/harness/askpass/proc-info';

describe('createProcReader (linux): what is actually readable for a root-owned process we did not create', () => {
  const reader = createProcReader('linux');

  it.skipIf(process.platform !== 'linux')('exe and environ of pid 1 are unreadable (null) — the read the old check depended on', async () => {
    // pid 1: always present and root-owned, so these are the reads a real sudo call would be refused.
    expect(await reader.exePath(1)).toBeNull();
    expect(await reader.environ(1)).toBeNull();
  });

  it.skipIf(process.platform !== 'linux')('status/comm/cmdline/stat of pid 1 stay readable — what the redesigned check uses instead', async () => {
    const uids = await reader.uids(1);
    expect(uids).not.toBeNull();
    // Effective uid 0 is the signal the parent check looks for; it also matches the real uid, which pid 1
    // (not ours) would fail.
    expect(uids?.effective).toBe(0);

    const comm = await reader.comm(1);
    expect(comm).not.toBeNull();
    expect(typeof comm).toBe('string');
    expect(comm!.length).toBeGreaterThan(0);

    expect(await reader.cmdline(1)).not.toBeNull();
    expect(await reader.startTime(1)).not.toBeNull();
    expect(await reader.ppid(1)).not.toBeNull();
  });
});
