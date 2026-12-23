// A shortcut (link) or a folder that is its own git repository never travels, and never stops everything else from travelling (review of the file sync).
// Real services and real git in temp folders.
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

const write = (root: string, f: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
const read = (root: string, f: string): string | null => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return null; } };
const repo = (dir: string, commit: boolean): void => {
  fs.mkdirSync(dir, { recursive: true }); execFileSync('git', ['init', '-q', dir]); write(dir, 'inside.txt', 'inside\n');
  if (commit) { execFileSync('git', ['-C', dir, 'add', 'inside.txt']); execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c']); }
};
const link = (root: string, f: string): boolean => { try { return fs.lstatSync(path.join(root, f)).isSymbolicLink(); } catch { return false; } };

async function pair(kind: 'personal' | 'project') {
  const root = (n: string): string => { const r = path.join(tmp(`left-${n}-`), kind === 'personal' ? 'Personal' : 'work'); fs.mkdirSync(r, { recursive: true }); return r; };
  const ra = root('A'); const rb = root('B');
  // WHY the older sync first for a project: two folders are one project on the Mesh by the history they share
  if (kind === 'project') {
    const url = path.join(tmp('github-'), `${repoNameForSpace({ id: 'project:work', kind: 'project', root: '' })}.git`);
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', url]);
    const older = async (name: string, r: string) => { const space: SyncSpace = { id: 'project:work', kind: 'project', root: r }; const git = new GitTransport({ deviceName: name }); await git.init(space); await git.setRemote(space, url); return { space, git }; };
    const a = await older('A', ra); const b = await older('B', rb);
    write(ra, 'start.txt', 's\n'); await a.git.push(a.space, 'sync'); await b.git.pull(b.space);
  }
  W = serviceWorld(['A', 'B'], { files: true });
  const A = await W.boot('A', { oldSyncTwoWay: () => false }); const B = await W.boot('B', { oldSyncTwoWay: () => false });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const share = async (): Promise<void> => {
    if (kind === 'personal') { await A.svc.syncPersonalFiles(ra); await B.svc.syncPersonalFiles(rb); return; }
    await A.svc.shareFolder(ra); await B.svc.shareFolder(rb);
  };
  return { A, B, ra, rb, share };
}
const settle = async (x: Awaited<ReturnType<typeof pair>>, cond: () => boolean): Promise<void> => {
  await W.until(async () => { await x.A.svc.sharedProject(x.ra)!.pump(); await x.B.svc.sharedProject(x.rb)!.pump(); return cond(); }, 'the files arrive', 120_000, 500);
};

describe.each(['personal', 'project'] as const)('links and nested repositories (%s)', (kind) => {
  it('are left out, everything else travels both ways, and the other device keeps what it has at those names', async () => {
    const x = await pair(kind); const { ra, rb } = x;
    write(ra, 'mine.txt', 'mine\n'); write(ra, 'docs/a.txt', 'a\n'); write(ra, 'was-file.txt', 'v1\n'); write(ra, 'was-dir/d.txt', 'd\n');
    await x.share(); await settle(x, () => read(rb, 'was-dir/d.txt') === 'd\n' && read(rb, 'mine.txt') === 'mine\n');
    // now A gets shortcuts and repositories, at the top and deeper, and two plain things turn into shortcuts
    fs.symlinkSync('mine.txt', path.join(ra, 'shortcut')); fs.symlinkSync('../mine.txt', path.join(ra, 'docs', 'deep-link'));
    repo(path.join(ra, 'cloned'), true); repo(path.join(ra, 'docs', 'empty-repo'), false);
    fs.rmSync(path.join(ra, 'was-file.txt')); fs.symlinkSync('mine.txt', path.join(ra, 'was-file.txt'));
    const moved = path.join(tmp('elsewhere-'), 'd'); fs.renameSync(path.join(ra, 'was-dir'), moved); fs.symlinkSync(moved, path.join(ra, 'was-dir'));
    write(rb, 'shortcut', 'B has a real file of that name\n'); write(rb, 'cloned/theirs.txt', 'B has a folder of that name\n');
    write(ra, 'later.txt', 'later\n'); write(rb, 'from-b.txt', 'b\n');
    await settle(x, () => read(rb, 'later.txt') === 'later\n' && read(ra, 'from-b.txt') === 'b\n');
    write(rb, 'was-file.txt', 'B edits it\n'); write(rb, 'was-dir/new-on-b.txt', 'n\n'); write(ra, 'later2.txt', '2\n');
    await settle(x, () => read(rb, 'later2.txt') === '2\n');
    await W.elapse(30_000, 5_000); await settle(x, () => true);
    // nothing was taken for a deletion, and what was there under the left-out names is untouched
    expect(read(rb, 'was-file.txt')).toBe('B edits it\n'); expect(read(rb, 'was-dir/d.txt')).toBe('d\n');
    expect(link(ra, 'shortcut') && link(ra, 'was-file.txt') && link(ra, 'was-dir') && link(ra, 'docs/deep-link')).toBe(true);
    expect(fs.existsSync(path.join(moved, 'new-on-b.txt'))).toBe(false);
    expect(fs.existsSync(path.join(rb, 'docs', 'deep-link'))).toBe(false); expect(fs.existsSync(path.join(rb, 'docs', 'empty-repo'))).toBe(false);
    expect(read(rb, 'cloned/inside.txt')).toBeNull(); expect(read(rb, 'cloned/theirs.txt')).toBe('B has a folder of that name\n');
    expect(read(ra, 'cloned/inside.txt')).toBe('inside\n');
    // and what B sent for those names has reached A (the waits above are for what travels the other way, so it may still be on its way)
    await W.until(async () => { await x.A.svc.sharedProject(ra)!.pump(); await x.B.svc.sharedProject(rb)!.pump(); return (await x.A.svc.sharedProject(ra)!.status()).leftOut.some((l) => l.path === 'was-dir/new-on-b.txt'); }, 'what was held back is listed', 120_000, 500);
    // and it is written down for a screen to say
    const left = (await x.A.svc.sharedProject(ra)!.status()).leftOut.map((l) => `${l.why} ${l.path}`).sort();
    expect(left.filter((l) => !l.startsWith('blocked '))).toEqual(['link docs/deep-link', 'link shortcut', 'link was-dir', 'link was-file.txt', 'repository cloned', 'repository docs/empty-repo']);
    // what the other device sent for those names is in the same list, as waiting
    expect(left).toContain('blocked was-dir/new-on-b.txt');
    // the shortcut goes away: what was held back for it arrives, and is not taken for deleted
    fs.rmSync(path.join(ra, 'was-dir'));
    await settle(x, () => read(ra, 'was-dir/new-on-b.txt') === 'n\n');
    expect(read(rb, 'was-dir/new-on-b.txt')).toBe('n\n');
  }, 600_000);
});
