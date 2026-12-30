// Each minute look at a missing project folder decides again between "can't be opened", "gone" and "fine": what it found first is never kept for good.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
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

const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

async function shared() {
  W = serviceWorld(['A'], { files: true });
  const home = tmp('homeA-'); const folder = path.join(home, 'proj'); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'a.txt'), 'one\n');
  const A = await W.boot('A', { homeFolder: home });
  await A.svc.createSet(); await A.svc.shareFolder(folder);
  await W.elapse(10_000, 5_000);
  const real = fs.realpathSync(folder);
  const reasons = async () => (await A.svc.projectAttention()).flatMap((p) => p.attention.map((x) => x.reason)).filter((r) => r.startsWith('project-root-gone'));
  const cannotLook = () => { hang.add(real); hang.add(folder); };
  return { A, folder, reasons, cannotLook };
}

describe('a project folder that could not be opened', () => {
  it('is said to be missing once it can be asked and is gone', async () => {
    const { folder, reasons, cannotLook } = await shared();
    cannotLook();
    await W.elapse(100_000, 5_000);
    expect(await reasons()).toEqual(['project-root-gone:unreadable']);
    fs.rmSync(folder, { recursive: true, force: true });
    await W.elapse(100_000, 5_000);                                            // still no answer: never "gone" on a guess
    expect(await reasons()).toEqual(['project-root-gone:unreadable']);
    hang.clear();
    await W.elapse(100_000, 5_000);
    expect(await reasons()).toEqual(['project-root-gone:missing']);
  });

  it('is taken up again by itself once it can be opened', async () => {
    const { A, folder, reasons, cannotLook } = await shared();
    cannotLook();
    await W.elapse(100_000, 5_000);
    expect(await reasons()).toEqual(['project-root-gone:unreadable']);
    hang.clear();
    await W.elapse(100_000, 5_000);
    expect(await reasons()).toEqual([]);
    expect(A.svc.projectShared(folder)).toBe(true);
  });

  it.runIf(canDenyAccess)('with no permission is "cannot be opened", not stopped; then fine again', async () => {
    const { folder, reasons } = await shared();
    fs.chmodSync(folder, 0o000);
    try {
      await W.elapse(100_000, 5_000);
      expect(await reasons()).toEqual(['project-root-gone:unreadable']);
    } finally { fs.chmodSync(folder, 0o755); }
    await W.elapse(100_000, 5_000);
    expect(await reasons()).toEqual([]);
  });
});
