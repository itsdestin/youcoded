// Deleting a version's lines: what stays, what goes, and that a kill at any disk operation is finished by asking again. Synthetic data, temp folders.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChatStore } from './store';
import { V, CHAT, tmpRoot } from '../../../../tests/mesh/support/store/testkit';
import { nl } from '../../../../tests/mesh/support/store/fixtures';
import { FaultFs, InjectedCrash } from '../../../../tests/mesh/support/store/fault-fs';
import { dropLockAsIfProcessDied } from './lock';

const MARK = 'ZEBRAMARKER';
const mk = (tag: string, n: number) => Array.from({ length: n }, (_, i) => nl({ type: 'user', uuid: `${tag}${i}`, message: { role: 'user', content: `${tag} ${'x'.repeat(30)} ${i}` } }));
const A = [...mk('keep', 12), ...mk(MARK, 18)];
const P = V(1); const C = V(2);
const opts = { chunkBytes: 600 };
const open = (root: string, f?: FaultFs): Promise<ChatStore> => ChatStore.open(root, { ...opts, ...(f ? { fs: f } : {}) });
async function setup(root: string): Promise<void> {
  const s = await open(root); await s.registerVersion(P, { chatId: CHAT, runtime: 'claude-code' }); await s.append(P, 0, 0, A); await s.forkVersion(P, 12, C); await s.close();
}
const marked = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).filter((f) => fs.readFileSync(f).includes(MARK));

describe('eraseVersion', () => {
  it('keeps only the lines a fork is built on, and nothing at all with 0', async () => {
    const t = await tmpRoot('erase-'); await setup(t.dir);
    const s = await open(t.dir);
    await s.eraseVersion(P, 12);
    expect(await s.read(P, 0, 0, 12)).toEqual(A.slice(0, 12));
    expect((await s.head(P)).lines).toBe(12);
    expect(marked(t.dir)).toEqual([]);
    expect(await s.read(C, 0, 0, 12)).toEqual(A.slice(0, 12));
    await s.eraseVersion(P, 0);
    expect((await s.listVersions()).map((v) => v.version.toString('hex'))).toEqual([C.toString('hex')]);
    await s.close(); await t.cleanup();
  });

  it('a kill at every disk operation: asking again finishes it, and the fork is never touched', async () => {
    const probe = await tmpRoot('erase-count-'); await setup(probe.dir);
    const pf = new FaultFs(0); const ps = await open(probe.dir, pf); const openOps = pf.ops; await ps.eraseVersion(P, 12); const total = pf.ops; await ps.close(); await probe.cleanup();
    expect(total - openOps).toBeGreaterThan(5);
    for (let k = openOps + 1; k <= total; k++) {
      const t = await tmpRoot('erase-crash-'); await setup(t.dir);
      let crashed = false;
      try { const s = await open(t.dir, new FaultFs(k)); await s.eraseVersion(P, 12); }
      catch (e) { if (!(e instanceof InjectedCrash)) throw e; crashed = true; }
      const where = `kill at op ${k} crashed=${crashed}`;
      dropLockAsIfProcessDied(t.dir);
      const s2 = await open(t.dir);
      await s2.eraseVersion(P, 12);
      expect((await s2.head(P)).lines, where).toBe(12);
      expect(await s2.read(C, 0, 0, 12), where).toEqual(A.slice(0, 12));
      expect(marked(t.dir), where).toEqual([]);
      await s2.close(); await t.cleanup();
    }
  }, 120_000);
});
