// A folder look that never answers (a dead network share, a drive that went away) is "unreadable", never "gone" or "empty" (review S5): nothing is reported as missing, and the loop goes on.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.cause instanceof Error ? r.cause.message : r.what); } }));
const hang = new Set<string>();
vi.mock('../../src/main/mesh/project-here', async (orig) => {
  const m = await orig<typeof import('../../src/main/mesh/project-here')>();
  return { ...m, projectFolderIsHere: (d: string) => (hang.has(d) ? new Promise<boolean>(() => undefined) : m.projectFolderIsHere(d)) };
});
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { hang.clear(); await W?.stopAll(); });

describe('a folder look that hangs', () => {
  it('is reported as unreadable once, never as missing or empty, and the loop is not stalled', async () => {
    W = serviceWorld(['A'], { files: true });
    const homeA = tmp('homeA-'); const folderA = path.join(homeA, 'proj'); fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'one\n');
    const A = await W.boot('A', { homeFolder: homeA });
    await A.svc.createSet(); await A.svc.shareFolder(folderA);
    await W.elapse(10_000, 5_000); reported.length = 0;
    hang.add(fs.realpathSync(folderA)); hang.add(folderA);
    await W.elapse(100_000, 5_000);
    expect(reported.filter((x) => x.startsWith('project-root-gone'))).toEqual(['project-root-gone:unreadable']);
    await W.elapse(180_000, 10_000);                                           // later looks hang too: still one report, still running
    expect(reported.filter((x) => x.startsWith('project-root-gone'))).toEqual(['project-root-gone:unreadable']);
    expect(A.svc.projectShared(folderA)).toBe(true);
  });
});
