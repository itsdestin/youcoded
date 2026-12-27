// The person's own files in ~/YouCoded/Personal keep travelling between devices through the Mesh after the switch (files.md bug 2, second half), and nothing
// the app keeps there does. Real services, real git, the REAL older two-way sync for the starting state; a bare repository in a temp folder stands in for GitHub.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { GitTransport } from '../../../src/main/sync-spaces/git-transport';
import { APP_PERSONAL_FOLDERS, isAppPersonalPath } from '../../../src/main/sync-spaces/personal-folders';
import type { SyncSpace } from '../../../src/main/sync-spaces/types';
import { serviceWorld } from '../service-world';
import { tmp } from '../helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const bare = (): string => { const d = path.join(tmp('github-'), 'yc-personal.git'); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', d]); return d; };
const write = (root: string, f: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
const read = (root: string, f: string): string => fs.readFileSync(path.join(root, f), 'utf8');
const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b0001';
/** One file the app writes in each of its folders, and one under each shape. */
const APP_FILES: Record<(typeof APP_PERSONAL_FOLDERS)[number], string> = { Conversations: `claude/${ID}.json`, ConversationNames: 'kept.json', Tags: `tag_${ID}.json`, ProjectSync: 'kept.json', Devices: `${ID}.json`, Handoffs: `claude/${ID}.json`, Leases: `${ID}.json`, Pages: 'kept.json' };
const APP = [...APP_PERSONAL_FOLDERS];
/** The person's own files (not the app's folders, not hidden ones), as relative paths.
 *  WHY walked by hand: hidden folders are never entered, because sync's own history changes while it is being read. */
const own = (root: string, at = ''): string[] => fs.readdirSync(path.join(root, at), { withFileTypes: true })
  .filter((d) => at !== '' || !d.name.startsWith('.'))
  .flatMap((d) => { const rel = at ? `${at}/${d.name}` : d.name; return d.isDirectory() ? own(root, rel) : d.isFile() && !isAppPersonalPath(rel) ? [rel] : []; }).sort();
const historyPaths = (root: string): string[] => execFileSync('git', ['--git-dir', path.join(root, '.youcoded', 'sync.git'), 'log', '--all', '--format=', '--name-only', '-m'], { encoding: 'utf8' }).split('\n').filter(Boolean);
const folder = (name: string): string => { const r = path.join(tmp(`personal-${name}-`), 'Personal'); fs.mkdirSync(r, { recursive: true }); return r; };

const older = async (name: string, root: string, url: string): Promise<{ space: SyncSpace; git: GitTransport }> => {
  const space: SyncSpace = { id: 'personal', kind: 'personal', root };
  const git = new GitTransport({ deviceName: name });
  await git.init(space); await git.setRemote(space, url);
  return { space, git };
};
/** Two devices kept their Personal folders in step through GitHub until the update. */
async function synced() {
  const url = bare(); const ra = folder('A'); const rb = folder('B');
  const a = await older('A', ra, url); const b = await older('B', rb, url);
  write(ra, 'notes.txt', 'one\ntwo\nthree\n'); write(ra, 'gone.txt', 'gone\n'); write(ra, 'Recipes/soup.md', 'soup\n'); write(ra, 'edited.txt', 'first\n');
  for (const f of APP) write(ra, `${f}/${APP_FILES[f]}`, `{"of":"${f}"}\n`);
  await a.git.push(a.space, 'sync'); await b.git.pull(b.space);
  return { url, a, b, ra, rb };
}
async function world(names: string[]) {
  W = serviceWorld(names, { files: true });
  const d: Record<string, Awaited<ReturnType<typeof W.boot>>> = {};
  for (const n of names) d[n] = await W.boot(n, { oldSyncTwoWay: () => false });
  await d[names[0]].svc.createSet();
  for (const n of names.slice(1)) await W.pair(names[0], n);
  await W.until(() => names.every((n) => d[n].svc.status().rosterCount >= names.length + 1), 'all know all', 60_000);
  return d;
}
type Devs = Awaited<ReturnType<typeof world>>;
const share = async (d: Devs, roots: Record<string, string>): Promise<void> => { for (const [n, r] of Object.entries(roots)) expect(await d[n].svc.syncPersonalFiles(r)).toBe(true); };
const settle = async (d: Devs, roots: Record<string, string>, cond: () => boolean): Promise<void> => {
  await W.until(async () => { for (const [n, r] of Object.entries(roots)) await d[n].svc.sharedProject(r)!.pump(); return cond(); }, 'the copies combine', 120_000, 500);
};
const same = (roots: string[], want: string[]): boolean => roots.every((r) => JSON.stringify(own(r)) === JSON.stringify(want));

describe('the Personal folder after the switch', () => {
  it('combines against what the devices last shared: a file deleted since stays deleted, equal files are not doubled, edits and new files arrive', async () => {
    const { ra, rb } = await synced();
    fs.rmSync(path.join(ra, 'gone.txt')); write(ra, 'edited.txt', 'first\nmore on A\n'); write(ra, 'new-a.txt', 'a\n'); write(rb, 'Recipes/new-b.md', 'b\n');
    const d = await world(['A', 'B']); await share(d, { A: ra, B: rb });
    const want = ['Recipes/new-b.md', 'Recipes/soup.md', 'edited.txt', 'new-a.txt', 'notes.txt'];
    await settle(d, { A: ra, B: rb }, () => same([ra, rb], want) && read(rb, 'edited.txt') === 'first\nmore on A\n');
    // and it stays that way, and later changes travel
    write(rb, 'later.txt', 'x\n'); fs.rmSync(path.join(rb, 'notes.txt'));
    await settle(d, { A: ra, B: rb }, () => same([ra, rb], ['Recipes/new-b.md', 'Recipes/soup.md', 'edited.txt', 'later.txt', 'new-a.txt']));
  }, 500_000);

  it('a device that missed the last GitHub changes does not double them or bring a deleted file back', async () => {
    const { a, ra, rb } = await synced();
    write(ra, 'edited.txt', 'first\nlast GitHub sync\n'); fs.rmSync(path.join(ra, 'gone.txt')); await a.git.push(a.space, 'sync');   // B never pulls this
    const d = await world(['A', 'B']); await share(d, { A: ra, B: rb });
    await settle(d, { A: ra, B: rb }, () => same([ra, rb], ['Recipes/soup.md', 'edited.txt', 'notes.txt']) && read(rb, 'edited.txt') === 'first\nlast GitHub sync\n');
  }, 500_000);

  it('the same file changed on both is kept twice; a device with no older history adds its files and receives the rest', async () => {
    const { ra, rb } = await synced();
    write(ra, 'notes.txt', 'one\nFROM-A\nthree\n'); write(rb, 'notes.txt', 'one\nFROM-B\nthree\n');
    const rc = folder('C'); write(rc, 'from-c.txt', 'c\n'); write(rc, 'Recipes/soup.md', 'soup\n');
    const d = await world(['A', 'B', 'C']); await share(d, { A: ra, B: rb, C: rc });
    const roots = [ra, rb, rc];
    await settle(d, { A: ra, B: rb, C: rc }, () => own(ra).length === 6 && same(roots, own(ra)));
    expect(own(ra).filter((f) => f.startsWith('notes')).map((f) => read(ra, f)).sort()).toEqual(['one\nFROM-A\nthree\n', 'one\nFROM-B\nthree\n']);
    expect(own(ra).filter((f) => f.includes('soup'))).toEqual(['Recipes/soup.md']);
  }, 600_000);

  it('nothing the app keeps there travels or enters the history, even when the folder\'s own .gitignore asks for it', async () => {
    const { ra, rb } = await synced();
    write(ra, '.gitignore', APP.map((f) => `!${f}/`).join('\n') + '\n!.youcoded/\n');
    const later = 'aaaaaaaa-6c1e-4f0a-9d57-3a1c2e4b0002';
    const onlyA = (f: (typeof APP)[number]): string => `${f}/${APP_FILES[f].replace(ID, later).replace('kept', 'only-a')}`;
    for (const f of APP) { write(ra, onlyA(f), 'a\n'); write(ra, `${f}/${APP_FILES[f]}`, 'changed on A\n'); }
    // the person's own things in folders of the same names
    const mine = ['Leases/flat.pdf', 'Devices/router.md', 'Tags/holiday.txt', 'Handoffs/monday.md', 'Conversations/with mum.txt'];
    for (const f of mine) write(ra, f, 'mine\n');
    write(ra, '.youcoded/mine.json', 't\n'); write(ra, '.directory', 'd\n'); write(ra, '._mine.txt', 'r\n'); write(ra, '.env', 'KEY=1\n'); write(ra, 'device.key', 'k\n'); write(ra, `conversations/claude/${later}.json`, 'a\n');
    write(ra, 'mine.txt', 'mine\n');
    const d = await world(['A', 'B']); await share(d, { A: ra, B: rb });
    await settle(d, { A: ra, B: rb }, () => own(rb).includes('mine.txt'));
    for (const f of APP) {
      expect(fs.existsSync(path.join(rb, onlyA(f))), f).toBe(false);
      if (f !== 'Leases') expect(read(rb, `${f}/${APP_FILES[f]}`)).toBe(`{"of":"${f}"}\n`);   // (the older sync never carried lease files)
    }
    await settle(d, { A: ra, B: rb }, () => mine.every((f) => fs.existsSync(path.join(rb, f))));
    for (const f of ['.youcoded/mine.json', '.directory', '._mine.txt', '.env', 'device.key', `conversations/claude/${later}.json`]) expect(fs.existsSync(path.join(rb, f)), f).toBe(false);
    const banned = (p: string): boolean => isAppPersonalPath(p) && !p.startsWith('.') || /^\.(youcoded\/|directory$|_)|\.env$|\.key$/.test(p);
    for (const r of [ra, rb]) expect(historyPaths(r).filter(banned)).toEqual([]);
  }, 500_000);

  it('hidden folders of the person\'s own travel; secrets and links the older sync had uploaded are not in what is shared', async () => {
    const { a, b, ra, rb } = await synced();
    write(ra, '.obsidian/app.json', '{}\n'); write(ra, '.plan', 'plan\n');
    write(ra, '.npmrc', 'token=1\n'); write(ra, 'Recipes/secrets.yaml', 'k: 1\n'); write(ra, 'credentials.ini', 'pw\n');
    fs.symlinkSync('soup.md', path.join(ra, 'Recipes', 'shortcut'));
    await a.git.push(a.space, 'sync'); await b.git.pull(b.space);
    const secret = ['.npmrc', 'Recipes/secrets.yaml', 'credentials.ini'];
    expect(historyPaths(ra)).toEqual(expect.arrayContaining(secret));   // (the older sync really had uploaded them)
    const d = await world(['A', 'B']); await share(d, { A: ra, B: rb });
    write(ra, '.obsidian/later.json', 'x\n'); write(ra, 'after.txt', '1\n');
    await settle(d, { A: ra, B: rb }, () => fs.existsSync(path.join(rb, '.obsidian', 'later.json')) && own(rb).includes('after.txt'));
    expect(read(rb, '.plan')).toBe('plan\n'); expect(read(rb, '.obsidian/app.json')).toBe('{}\n');
    const shared = execFileSync('git', ['--git-dir', path.join(ra, '.youcoded', 'sync.git'), 'log', 'main', '--format=', '--name-only', '-m'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    expect(shared.filter((p) => [...secret, 'Recipes/shortcut'].includes(p))).toEqual([]);
    // and each device still has its own copies on disk
    for (const r of [ra, rb]) for (const f of secret) expect(fs.existsSync(path.join(r, f)), f).toBe(true);
  }, 500_000);

  it('a file moved into one of the app\'s folders only ever goes to the trash on the other devices, and moving it back restores it', async () => {
    const { ra, rb } = await synced();
    const d = await world(['A', 'B']); await share(d, { A: ra, B: rb });
    write(ra, 'go.txt', 'precious\n');
    await settle(d, { A: ra, B: rb }, () => own(rb).includes('go.txt'));
    fs.renameSync(path.join(ra, 'go.txt'), path.join(ra, 'ProjectSync', 'go.txt'));
    await settle(d, { A: ra, B: rb }, () => !own(rb).includes('go.txt'));
    const kept = (fs.readdirSync(path.join(rb, '.youcoded', 'deleted'), { recursive: true }) as string[]).filter((f) => f.endsWith('go.txt'));
    expect(kept.map((f) => read(path.join(rb, '.youcoded', 'deleted'), f))).toEqual(['precious\n']);
    expect(fs.existsSync(path.join(rb, 'ProjectSync', 'go.txt'))).toBe(false);
    fs.renameSync(path.join(ra, 'ProjectSync', 'go.txt'), path.join(ra, 'go.txt'));
    await settle(d, { A: ra, B: rb }, () => own(rb).includes('go.txt') && read(rb, 'go.txt') === 'precious\n');
  }, 500_000);

  it('the person\'s own files in a Pages folder travel, carried by the Pages share', async () => {
    const ra = folder('A'); const rb = folder('B');
    write(ra, 'Pages/my novel/chapter 1.md', 'once\n');
    const d = await world(['A', 'B']);
    for (const [n, r] of [['A', ra], ['B', rb]] as const) expect(await d[n].svc.syncPersonalPages(path.join(r, 'Pages'))).toBe(true);
    await settle(d, { A: path.join(ra, 'Pages'), B: path.join(rb, 'Pages') }, () => fs.existsSync(path.join(rb, 'Pages', 'my novel', 'chapter 1.md')));
  }, 500_000);

  it('app folders sent by another device are never written, and their later removal deletes nothing here', async () => {
    const ra = folder('A'); const rb = folder('B');
    write(ra, 'mine.txt', 'mine\n'); write(rb, `Conversations/claude/${ID}.json`, 'real\n');
    const d = await world(['A', 'B']); await share(d, { A: ra, B: rb });
    await settle(d, { A: ra, B: rb }, () => own(rb).includes('mine.txt'));
    // a device whose app does not keep them out: the files are put into its history by hand
    const git = (...args: string[]): void => { execFileSync('git', ['--git-dir', path.join(ra, '.youcoded', 'sync.git'), '--work-tree', ra, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]); };
    write(ra, `Conversations/claude/${ID}.json`, 'theirs\n'); write(ra, `Devices/${ID}.json`, 'p\n');
    git('add', '-f', `Conversations/claude/${ID}.json`, `Devices/${ID}.json`); git('commit', '-q', '-m', 'planted');
    write(ra, 'after.txt', '1\n');
    await settle(d, { A: ra, B: rb }, () => own(rb).includes('after.txt'));
    expect(read(rb, `Conversations/claude/${ID}.json`)).toBe('real\n'); expect(fs.existsSync(path.join(rb, 'Devices'))).toBe(false);
    git('rm', '-q', '-f', '--sparse', '--cached', `Conversations/claude/${ID}.json`, `Devices/${ID}.json`); git('commit', '-q', '-m', 'removed');
    write(ra, 'after2.txt', '2\n');
    await settle(d, { A: ra, B: rb }, () => own(rb).includes('after2.txt'));
    expect(read(rb, `Conversations/claude/${ID}.json`)).toBe('real\n');
  }, 500_000);
});
