// Project files over the mesh through the REAL services (two devices, in-memory relay, virtual clock, real git underneath): a project folder registered on both,
// an edit on A appears on B; both edit the same file and both versions are kept (the clash rule); a project this device did not register is never downloaded;
// and with the fence closed no project carrier exists.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SyncSpace } from '../../src/main/sync-spaces/types';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

async function two() {
  W = serviceWorld(['A', 'B'], { files: true });
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const spaceOf = (n: string): SyncSpace => { const root = path.join(tmp(`files-${n}-`), 'work'); fs.mkdirSync(root, { recursive: true }); return { id: 'project:p1', kind: 'project', root }; };
  const sa = spaceOf('A'); const sb = spaceOf('B');
  const pa = await A.svc.registerProject(sa, 'p1'); const pb = await B.svc.registerProject(sb, 'p1');
  /** One round on both devices, then let the frames travel. */
  const round = async (): Promise<void> => { await pa.pump(); await pb.pump(); };
  return { A, B, sa, sb, pa, pb, round };
}
const files = (root: string): string[] => fs.readdirSync(root).filter((f) => !f.startsWith('.')).sort();

describe('project files over the real services', () => {
  it('an edit on A appears on B', async () => {
    const { sa, sb, round } = await two();
    fs.writeFileSync(path.join(sa.root, 'notes.txt'), 'written on A\n');
    await W.until(async () => { await round(); return fs.existsSync(path.join(sb.root, 'notes.txt')); }, 'the file reaches B', 60_000, 500);
    expect(fs.readFileSync(path.join(sb.root, 'notes.txt'), 'utf8')).toBe('written on A\n');
    // and a change back
    fs.writeFileSync(path.join(sb.root, 'notes.txt'), 'written on A\nand B\n');
    await W.until(async () => { await round(); return fs.readFileSync(path.join(sa.root, 'notes.txt'), 'utf8').includes('and B'); }, 'the edit reaches A', 60_000, 500);
  }, 300_000);

  it('both edit the same file: both versions are kept, the same on both devices, and no folder-mismatch is ever raised', async () => {
    const { sa, sb, pa, pb, A, B, round } = await two();
    // a shared starting point first (two folders that each began on their own are "diverged", a different case)
    fs.writeFileSync(path.join(sa.root, 'f.txt'), 'one\ntwo\nthree\n');
    await W.until(async () => { await round(); return fs.existsSync(path.join(sb.root, 'f.txt')); }, 'the starting file reaches B', 60_000, 500);
    await W.until(async () => { await round(); return true; }, 'settled', 1_000, 500);
    fs.writeFileSync(path.join(sa.root, 'f.txt'), 'one\nFROM-A\nthree\n');
    fs.writeFileSync(path.join(sb.root, 'f.txt'), 'one\nFROM-B\nthree\n');
    // WHY the long failure text: when this does not converge the next reader needs each device's files, heads and who said hello, not just "not true"
    const explain = async (): Promise<string> => {
      const one = async (n: string, root: string, p: typeof pa, id: string) => { const st = await p.status(); return `${n}(${id.slice(0, 6)}): files=${JSON.stringify(files(root).map((f) => `${f}=${JSON.stringify(fs.readFileSync(path.join(root, f), 'utf8'))}`))} head=${await p.head()} heardFrom=${JSON.stringify(Object.entries(st.peers).map(([k, v]) => `${k.slice(0, 6)}:${String(v).slice(0, 7)}`))} refused=${JSON.stringify(st.refused)} diverged=${JSON.stringify(st.diverged)} stats=${JSON.stringify(p.stats)}`; };
      return `${await one('A', sa.root, pa, A.svc.status().deviceId)}\n${await one('B', sb.root, pb, B.svc.status().deviceId)}\nlog tail: ${W.logs.slice(-8).join(' | ')}`;
    };
    try { await W.until(async () => { await round(); return files(sa.root).length === 2 && files(sb.root).length === 2; }, 'both versions exist on both devices', 120_000, 500); }
    catch (e) { throw new Error(`${(e as Error).message}\n${await explain()}`); }
    expect(files(sa.root)).toEqual(files(sb.root));
    const texts = (root: string): string[] => files(root).map((f) => fs.readFileSync(path.join(root, f), 'utf8')).sort();
    expect(texts(sa.root)).toEqual(['one\nFROM-A\nthree\n', 'one\nFROM-B\nthree\n']);
    expect(texts(sb.root)).toEqual(texts(sa.root));
    expect(W.logs.filter((l) => l.includes('files-folder-mismatch'))).toEqual([]);
  }, 400_000);

  it('a project this device did not register is not downloaded', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const rootA = path.join(tmp('files-A-'), 'work'); fs.mkdirSync(rootA, { recursive: true });
    const pa = await A.svc.registerProject({ id: 'project:p1', kind: 'project', root: rootA }, 'p1');
    fs.writeFileSync(path.join(rootA, 'secret.txt'), 'only on A\n');
    await pa.pump(); await W.elapse(10_000, 1_000); await pa.pump();
    // B never registered p1: nothing of it exists anywhere under B's data
    expect(JSON.stringify(fs.readdirSync(B.dir, { recursive: true }))).not.toContain('secret');
  }, 300_000);

  it('with the fence closed there is no project carrier', async () => {
    W = serviceWorld(['A']);
    const A = await W.boot('A'); await A.svc.createSet();
    await expect(A.svc.registerProject({ id: 'project:p1', kind: 'project', root: tmp('x-') }, 'p1')).rejects.toThrow('project files are not running');
  }, 60_000);

  it('unsharing a folder waits for a running gathering of packs before the project is let go', async () => {
    const { A, sa, pa } = await two();
    const priv = pa as unknown as { consolidating: Promise<void> | null };
    let release!: () => void; priv.consolidating = new Promise<void>((r) => { release = r; });
    const waited = vi.spyOn(pa, 'storeIdle'); const dropped = vi.spyOn(pa, 'dropAcks');   // dropAcks runs when the project is let go
    const done = A.svc.unshareFolder(sa.root, sa);
    await vi.waitFor(() => expect(waited).toHaveBeenCalled(), { timeout: 20_000 });
    for (let i = 0; i < 60; i++) await new Promise<void>((r) => setImmediate(r));
    expect(dropped, 'still held while the gathering runs').not.toHaveBeenCalled();
    priv.consolidating = null; release();
    await done;
    expect(dropped).toHaveBeenCalled();
  }, 300_000);
});
