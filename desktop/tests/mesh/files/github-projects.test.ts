// Projects two devices already synced through GitHub are one project on the Mesh, without asking (design 2.9; files.md bug 2).
// Real services, real git, the REAL older two-way sync to set up the starting state; a bare repository in a temp folder stands in for GitHub.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { GitTransport } from '../../../src/main/sync-spaces/git-transport';
import { repoNameForSpace } from '../../../src/main/sync-spaces/space-manager';
import type { SyncSpace } from '../../../src/main/sync-spaces/types';
import { serviceWorld } from '../service-world';
import { tmp } from '../helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

// the repository is named from the folder, as the older sync names it; its address is written with "/" as a GitHub address is, also on Windows
const bare = (): string => { const d = path.join(tmp('github-'), `${repoNameForSpace({ id: 'project:work', kind: 'project', root: '' })}.git`); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', d]); return d.replace(/\\/g, '/'); };
const write = (root: string, f: string, text: string): void => { fs.writeFileSync(path.join(root, f), text); };
const files = (root: string): string[] => fs.readdirSync(root).filter((f) => !f.startsWith('.')).sort();
const read = (root: string, f: string): string => fs.readFileSync(path.join(root, f), 'utf8');
const oldHistories = (root: string): string[] => fs.readdirSync(path.join(root, '.youcoded')).filter((n) => n.startsWith('sync.old-'));
const olderSync = async (name: string, url: string): Promise<{ space: SyncSpace; git: GitTransport }> => {
  const root = path.join(tmp(`gh-${name}-`), 'work'); fs.mkdirSync(root, { recursive: true });
  const space: SyncSpace = { id: 'project:work', kind: 'project', root };
  const git = new GitTransport({ deviceName: name });
  await git.init(space); await git.setRemote(space, url);
  return { space, git };
};
/** Both devices have the same project, kept in step by the older GitHub sync until the update. */
async function synced() {
  const url = bare();
  const a = await olderSync('A', url); const b = await olderSync('B', url);
  write(a.space.root, 'shared.txt', 'one\ntwo\nthree\n'); write(a.space.root, 'old.txt', 'old\n'); write(a.space.root, 'edited.txt', 'first\n');
  await a.git.push(a.space, 'sync'); await b.git.pull(b.space);
  expect(files(b.space.root)).toEqual(['edited.txt', 'old.txt', 'shared.txt']);
  return { url, a, b, ra: a.space.root, rb: b.space.root };
}
async function mesh(on: Record<string, string[]>, off: Record<string, string[]> = {}) {
  W = serviceWorld(['A', 'B'], { files: true });
  const extra = (n: string) => ({ oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: on[n] ?? [], off: off[n] ?? [] }) });
  const A = await W.boot('A', extra('A')); const B = await W.boot('B', extra('B'));
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  await A.svc.reconcileSyncedProjects(); await B.svc.reconcileSyncedProjects();
  return { A, B };
}
async function restart(a: string[], b: string[]): Promise<void> {
  for (const [n, on] of [['A', a], ['B', b]] as const) {
    await W.stop(n);
    const d = await W.boot(n, { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on, off: [] }) });
    await d.svc.reconcileSyncedProjects();
    for (const f of on) await d.svc.sharedProject(f)!.pump();
  }
}
const rounds = async (ra: string, rb: string, A: { svc: { sharedProject(f: string): { pump(): Promise<unknown> } | null } }, B: typeof A, cond: () => boolean): Promise<void> => {
  await W.until(async () => { await A.svc.sharedProject(ra)?.pump(); await B.svc.sharedProject(rb)?.pump(); return cond(); }, 'the two copies combine', 120_000, 500);
};

describe('projects already synced through GitHub', () => {
  it('are recognised as the same project and combine against what they last shared: edits and deletions on each side arrive, nothing is doubled', async () => {
    const { ra, rb } = await synced();
    // after the update each device worked on alone
    write(ra, 'edited.txt', 'first\nmore on A\n'); fs.rmSync(path.join(ra, 'old.txt')); write(ra, 'new-a.txt', 'a\n');
    write(rb, 'new-b.txt', 'b\n');
    const { A, B } = await mesh({ A: [ra], B: [rb] });
    const want = ['edited.txt', 'new-a.txt', 'new-b.txt', 'shared.txt'];
    await rounds(ra, rb, A, B, () => JSON.stringify(files(ra)) === JSON.stringify(want) && JSON.stringify(files(rb)) === JSON.stringify(want));
    expect(read(rb, 'edited.txt')).toBe('first\nmore on A\n');
    // the newest set-aside history stays (going back to the older sync needs it); an earlier one that holds nothing the new one does not is removed at a later start
    for (const r of [ra, rb]) { expect(oldHistories(r)).toHaveLength(1); fs.cpSync(path.join(r, '.youcoded', oldHistories(r)[0]), path.join(r, '.youcoded', 'sync.old-1.git'), { recursive: true }); }
    const newest = [ra, rb].map((r) => oldHistories(r).find((n) => n !== 'sync.old-1.git'));
    await restart([ra], [rb]);
    expect([ra, rb].map((r) => oldHistories(r))).toEqual(newest.map((n) => [n]));
  }, 400_000);

  it('an older history holding anything the new one does not is kept', async () => {
    const { ra, rb } = await synced();
    const old = (args: string[]): string => execFileSync('git', ['--git-dir', path.join(ra, '.youcoded', 'sync.git'), ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
    old(['update-ref', 'refs/heads/kept-aside', old(['commit-tree', 'HEAD^{tree}', '-m', 'only here'])]);
    await mesh({ A: [ra], B: [rb] });
    for (const r of [ra, rb]) fs.cpSync(path.join(r, '.youcoded', oldHistories(r)[0]), path.join(r, '.youcoded', 'sync.old-9999999999999.git'), { recursive: true });
    await restart([ra], [rb]);
    expect(oldHistories(ra)).toHaveLength(2); expect(oldHistories(rb)).toEqual(['sync.old-9999999999999.git']);
  }, 400_000);

  it('combine when one device had not fetched the newest GitHub version', async () => {
    const { a, ra, rb } = await synced();
    write(ra, 'edited.txt', 'first\nlast GitHub sync\n'); await a.git.push(a.space, 'sync');   // B never pulls this
    write(ra, 'new-a.txt', 'a\n'); write(rb, 'new-b.txt', 'b\n');
    const { A, B } = await mesh({ A: [ra], B: [rb] });
    const want = ['edited.txt', 'new-a.txt', 'new-b.txt', 'old.txt', 'shared.txt'];
    await rounds(ra, rb, A, B, () => JSON.stringify(files(ra)) === JSON.stringify(want) && JSON.stringify(files(rb)) === JSON.stringify(want));
    expect(read(rb, 'edited.txt')).toBe('first\nlast GitHub sync\n');
  }, 400_000);

  it('the same file changed on both is kept twice, on both', async () => {
    const { ra, rb } = await synced();
    write(ra, 'shared.txt', 'one\nFROM-A\nthree\n'); write(rb, 'shared.txt', 'one\nFROM-B\nthree\n');
    const { A, B } = await mesh({ A: [ra], B: [rb] });
    await rounds(ra, rb, A, B, () => files(ra).length === 4 && JSON.stringify(files(ra)) === JSON.stringify(files(rb)));
    const texts = (r: string): string[] => files(r).filter((f) => f.startsWith('shared')).map((f) => read(r, f)).sort();
    expect(texts(ra)).toEqual(['one\nFROM-A\nthree\n', 'one\nFROM-B\nthree\n']); expect(texts(rb)).toEqual(texts(ra));
  }, 400_000);

  it('GitHub is not written to by the Mesh', async () => {
    const { url, ra, rb } = await synced();
    const refs = (): string => execFileSync('git', ['--git-dir', url, 'for-each-ref'], { encoding: 'utf8' });
    const before = refs();
    write(ra, 'new-a.txt', 'a\n');
    const { A, B } = await mesh({ A: [ra], B: [rb] });
    await rounds(ra, rb, A, B, () => files(rb).includes('new-a.txt'));
    expect(refs()).toBe(before);
  }, 400_000);

  it('a project the person stopped syncing stops on the Mesh too', async () => {
    const { ra, rb } = await synced();
    const off: Record<string, string[]> = { A: [] };
    const on: Record<string, string[]> = { A: [ra], B: [rb] };
    const { A } = await mesh(on, off);
    expect(A.svc.sharedProject(ra)).not.toBeNull();
    on.A = []; off.A = [ra];
    await A.svc.reconcileSyncedProjects();
    expect(A.svc.sharedProject(ra)).toBeNull();
    await A.svc.reconcileSyncedProjects();
    expect(A.svc.sharedProject(ra)).toBeNull();
  }, 300_000);

  it('a device that loses its history while both are idle on the GitHub version is still sent the project', async () => {
    const { ra, rb } = await synced();
    const { A, B } = await mesh({ A: [ra], B: [rb] });
    for (let i = 0; i < 4; i++) { await A.svc.sharedProject(ra)!.pump(); await B.svc.sharedProject(rb)!.pump(); await W.elapse(5_000, 1_000); }
    // what repair() does when the carrier copy is not whole
    await B.svc.sharedProject(rb)!.rejoinWithoutBase();
    fs.rmSync(path.join(rb, '.youcoded', 'sync.git', 'index'), { force: true });
    execFileSync('git', ['--git-dir', path.join(rb, '.youcoded', 'sync.git'), 'update-ref', '-d', 'refs/heads/main']);
    write(rb, 'new-on-b.txt', 'b\n');
    await W.until(async () => { await A.svc.sharedProject(ra)!.pump(); await B.svc.sharedProject(rb)!.pump(); return files(ra).includes('new-on-b.txt'); }, 'A receives what B wrote', 600_000, 30_000);
  }, 500_000);

  it('a device that recorded the repository\'s older address (a renamed account) is still the same project', async () => {
    const { url, ra, rb } = await synced();
    execFileSync('git', ['--git-dir', path.join(rb, '.youcoded', 'sync.git'), 'config', 'remote.origin.url', `https://github.com/old-name/${path.basename(url)}`]);
    write(ra, 'new-a.txt', 'a\n'); write(rb, 'new-b.txt', 'b\n');
    const { A, B } = await mesh({ A: [ra], B: [rb] });
    await rounds(ra, rb, A, B, () => files(ra).includes('new-b.txt') && files(rb).includes('new-a.txt'));
  }, 400_000);

  it('a folder copied by hand does not take the original\'s place, even when it is looked at first', async () => {
    const { ra, rb } = await synced();
    const copy = path.join(path.dirname(ra), 'aaa work copy'); fs.cpSync(ra, copy, { recursive: true });
    write(copy, 'only-in-copy.txt', 'c\n'); write(ra, 'new-a.txt', 'a\n');
    const { A, B } = await mesh({ A: [copy, ra], B: [rb] });
    await rounds(ra, rb, A, B, () => files(rb).includes('new-a.txt'));
    await W.elapse(30_000, 5_000);
    expect(files(rb)).not.toContain('only-in-copy.txt');
  }, 400_000);

  it('two folders that only share a name are not combined', async () => {
    const x = await olderSync('A', bare()); const y = await olderSync('B', bare());
    write(x.space.root, 'x.txt', 'x\n'); write(y.space.root, 'y.txt', 'y\n');
    await x.git.push(x.space, 'sync'); await y.git.push(y.space, 'sync');
    const { A, B } = await mesh({ A: [x.space.root], B: [y.space.root] });
    for (let i = 0; i < 10; i++) { await A.svc.sharedProject(x.space.root)!.pump(); await B.svc.sharedProject(y.space.root)!.pump(); await W.elapse(5_000, 1_000); }
    expect(files(x.space.root)).toEqual(['x.txt']); expect(files(y.space.root)).toEqual(['y.txt']);
  }, 300_000);
});
