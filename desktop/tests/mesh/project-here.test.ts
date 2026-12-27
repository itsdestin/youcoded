// The Resume rows carry "this chat's project is not on this device" (shown as "(Not Available)"), asked asynchronously, once per folder, cached.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markMissingProjects, resetProjectHereCacheForTests } from '../../src/main/mesh/project-here';
import type { PastSession } from '../../src/shared/types';

const row = (id: string, projectPath: string, over: Partial<PastSession> = {}): PastSession => ({ sessionId: id, name: id, projectSlug: '', projectPath, lastModified: 1, size: 1, ...over });
beforeEach(() => resetProjectHereCacheForTests());

describe('markMissingProjects', () => {
  it('marks only the rows whose folder is gone; the rest come back untouched', async () => {
    const here = os.tmpdir(); const gone = path.join(os.tmpdir(), 'no-such-project-' + process.pid);
    const out = await markMissingProjects([row('a', here), row('b', gone), row('c', ''), row('d', gone, { missingProject: true })]);
    expect(out.map((r) => !!r.missingProject)).toEqual([false, true, false, true]);
  });
  it('a list where nothing is missing is the same array', async () => {
    const rows = [row('a', os.tmpdir())];
    expect(await markMissingProjects(rows)).toBe(rows);
  });
  it('asks once per folder, not once per row, and remembers the answer for a while', async () => {
    const gone = path.join(os.tmpdir(), 'no-such-project-' + process.pid);
    const spy = vi.spyOn(fs.promises, 'stat');
    const rows = Array.from({ length: 500 }, (_, i) => row('r' + i, gone));
    await markMissingProjects(rows);
    expect(spy.mock.calls.filter((c) => c[0] === gone)).toHaveLength(1);
    await markMissingProjects(rows);
    expect(spy.mock.calls.filter((c) => c[0] === gone)).toHaveLength(1);   // cached
    spy.mockRestore();
  });
});
