// pages sharing task 12 (part 2): replacing a page's files without ever leaving half of two versions. A failure is
// injected after every step, then the start-up recovery runs: the page must be wholly the old one or wholly the new
// one, must open (page.html and page.json readable), and must carry no marker or temp folder.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPackage } from '../src/main/pages/sharing/package-format';
import { PageVersions } from '../src/main/pages/page-versions';
import { swapPackage, recoverSwap, diskContentId } from '../src/main/pages/sharing/page-swap';
import { readRecord, writeRecord, type ShareRecord } from '../src/main/pages/sharing/share-record';

const OLD = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 1, pageHtml: '<h1>old</h1>', pageMd: 'old notes',
  pageJson: { name: 'Money', connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs', 'old-helper.mjs'] },
  programs: { 'run.mjs': 'run old', 'old-helper.mjs': 'helper old' } });
const NEW = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 2, pageHtml: '<h1>new</h1>',
  pageJson: { name: 'Money', connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs', 'new-helper.mjs'] },
  programs: { 'run.mjs': 'run new', 'new-helper.mjs': 'helper new' } });

let root: string; let pageDir: string; let versions: PageVersions;
const oldRecord: ShareRecord = { v: 1, packageId: 'money-3f9a2c', origin: 'catalog', source: { kind: 'catalog', id: 'money-3f9a2c' }, contentId: OLD.contentId, displayVersion: 1 };
const newRecord: ShareRecord = { ...oldRecord, contentId: NEW.contentId, displayVersion: 2 };
const names = async () => (await fs.readdir(pageDir)).sort();

async function writeOld() {
  for (const f of OLD.files) await fs.writeFile(path.join(pageDir, f.path), f.bytes);
  await fs.writeFile(path.join(pageDir, 'data.json'), '{"data":{"mine":1}}');
  await fs.writeFile(path.join(pageDir, 'my-photo.png'), 'person file outside the package');
  await writeRecord(pageDir, oldRecord);
}
async function pinned() { const r = await versions.checkpoint('p', 'before update', { full: true, pinned: true }); if (!r.ok) throw new Error(r.message); return String(r.at); }

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'swap-'));
  pageDir = path.join(root, 'Pages', 'money');
  await fs.mkdir(pageDir, { recursive: true });
  versions = new PageVersions({ root: () => root, pageDir: async () => pageDir });
  await writeOld();
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

describe('swap: the normal run', () => {
  it('writes the new files, removes the old package files the new one dropped, keeps everything else, writes the record last', async () => {
    await swapPackage({ pageDir, files: NEW.files, record: newRecord, checkpointAt: await pinned() });
    expect(await names()).toEqual(['.share', 'data.json', 'my-photo.png', 'new-helper.mjs', 'page.html', 'page.json', 'run.mjs']);
    expect(await fs.readFile(path.join(pageDir, 'data.json'), 'utf8')).toBe('{"data":{"mine":1}}');
    expect(await diskContentId(pageDir)).toBe(NEW.contentId);
    expect(await readRecord(pageDir)).toEqual(newRecord);
  });

  it('writes the pending marker before touching any file, and a temp folder that is a dot name', async () => {
    const seen: string[] = [];
    await swapPackage({ pageDir, files: NEW.files, record: newRecord, checkpointAt: await pinned(), hooks: { after: async (step) => {
      if (step === 'pending') { seen.push(`pending:${JSON.stringify((await readRecord(pageDir))?.pending?.contentId)}:${await fs.readFile(path.join(pageDir, 'page.html'), 'utf8')}`); }
      if (step === 'staged') seen.push('staged:' + (await names()).filter((n) => n.startsWith('.swap-')).length);
    } } });
    expect(seen).toEqual([`pending:${JSON.stringify(NEW.contentId)}:<h1>old</h1>`, 'staged:1']);
    expect((await names()).some((n) => n.startsWith('.swap-'))).toBe(false);
  });

  it('refuses a file whose bytes do not match what was handed in, before any file is replaced', async () => {
    // a staged copy that differs from the source (disk trouble) must stop the swap while the page is still wholly old
    await expect(swapPackage({ pageDir, files: NEW.files, record: newRecord, checkpointAt: await pinned(), hooks: { corruptStaged: 'page.html' } })).rejects.toThrow(/verify|match/i);
    await recoverSwap(pageDir, (at) => versions.restorePinned('p', at));
    expect(await diskContentId(pageDir)).toBe(OLD.contentId);
  });
});

describe('swap: a failure after every step leaves a wholly old or wholly new page', () => {
  // The design's steps: marker, staged copy, each file moved (page.html last), dropped files removed, record.
  const steps = ['pending', 'staged', 'moved:1', 'moved:2', 'moved:3', 'moved:page.html', 'dropped', 'record'];
  it('reports exactly those steps for a four-file package', async () => {
    const seen: string[] = [];
    await swapPackage({ pageDir, files: NEW.files, record: newRecord, checkpointAt: await pinned(), hooks: { after: (s) => { seen.push(s); } } });
    expect(seen).toEqual(steps);
  });
  for (const step of steps) {
    it(`failing right after "${step}"`, async () => {
      const at = await pinned();
      await expect(swapPackage({ pageDir, files: NEW.files, record: newRecord, checkpointAt: at, hooks: { after: (s) => { if (s === step) throw new Error('boom'); } } })).rejects.toThrow('boom');
      const result = await recoverSwap(pageDir, (a) => versions.restorePinned('p', a));
      const id = await diskContentId(pageDir);
      expect([OLD.contentId, NEW.contentId]).toContain(id);
      const rec = await readRecord(pageDir);
      expect(rec?.pending).toBeUndefined();
      // the record and the files agree after recovery
      expect(rec?.contentId).toBe(id);
      expect(rec?.displayVersion).toBe(id === NEW.contentId ? 2 : 1);
      // opens: the two files the page needs are whole, and no temp folder is left
      JSON.parse(await fs.readFile(path.join(pageDir, 'page.json'), 'utf8'));
      expect(await fs.readFile(path.join(pageDir, 'page.html'), 'utf8')).toMatch(/<h1>(old|new)<\/h1>/);
      expect((await names()).some((n) => n.startsWith('.swap-'))).toBe(false);
      // the person's own data and files are untouched in every case
      expect(await fs.readFile(path.join(pageDir, 'data.json'), 'utf8')).toBe('{"data":{"mine":1}}');
      expect(await fs.readFile(path.join(pageDir, 'my-photo.png'), 'utf8')).toBe('person file outside the package');
      expect(['none', 'finished', 'restored']).toContain(result);
    });
  }

  it('finishes a swap whose files all landed (only the record was missing) instead of rolling back', async () => {
    await expect(swapPackage({ pageDir, files: NEW.files, record: newRecord, checkpointAt: await pinned(), hooks: { after: (s) => { if (s === 'dropped') throw new Error('boom'); } } })).rejects.toThrow();
    expect(await recoverSwap(pageDir, (a) => versions.restorePinned('p', a))).toBe('finished');
    expect(await diskContentId(pageDir)).toBe(NEW.contentId);
  });

  it('rolls back from the restore point when the files are a mixture', async () => {
    await expect(swapPackage({ pageDir, files: NEW.files, record: newRecord, checkpointAt: await pinned(), hooks: { after: (s) => { if (s === 'moved:1') throw new Error('boom'); } } })).rejects.toThrow();
    expect(await recoverSwap(pageDir, (a) => versions.restorePinned('p', a))).toBe('restored');
    expect(await diskContentId(pageDir)).toBe(OLD.contentId);
    expect(await fs.readFile(path.join(pageDir, 'old-helper.mjs'), 'utf8')).toBe('helper old');
    // a file only the new version has, moved before the failure, does not stay behind
    expect(await names()).not.toContain('new-helper.mjs');
  });

  it('recovery of a page with no marker only removes stray temp folders', async () => {
    await fs.mkdir(path.join(pageDir, '.swap-abc'), { recursive: true });
    expect(await recoverSwap(pageDir, async () => ({ ok: true }))).toBe('none');
    expect((await names()).some((n) => n.startsWith('.swap-'))).toBe(false);
  });
});

describe('swap: recovery when the page list is read', () => {
  it('the store rolls back a cut-short update before listing the page', async () => {
    const { PagesStore } = await import('../src/main/pages/pages-store');
    const home = path.join(root, 'Personal'); await fs.mkdir(path.join(home, 'Pages'), { recursive: true });
    await fs.rename(pageDir, path.join(home, 'Pages', 'money')); const dir = path.join(home, 'Pages', 'money');
    const v = new PageVersions({ root: () => root, pageDir: async () => dir });
    const at = await v.checkpoint('personal:money', 'before update', { full: true, pinned: true }); if (!at.ok) throw new Error('x');
    await expect(swapPackage({ pageDir: dir, files: NEW.files, record: newRecord, checkpointAt: String(at.at), hooks: { after: (s) => { if (s === 'moved:1') throw new Error('boom'); } } })).rejects.toThrow();
    const store = new PagesStore({ personalRoot: () => home, listProjects: async () => [], deviceId: () => null, localFallbackDir: () => root, recoverSwap: (id, d) => recoverSwap(d, (a) => v.restorePinned(id, a)) });
    await store.list();
    expect(await diskContentId(dir)).toBe(OLD.contentId);
    expect((await readRecord(dir))?.pending).toBeUndefined();
  });
});

describe('swap: a folder inside the page that is a link', () => {
  it('is refused: nothing is written into the place it points at, and the page is put back', async () => {
    const outside = path.join(root, 'elsewhere'); await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(pageDir, 'lib'));
    const pkg = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 3, pageHtml: '<h1>three</h1>',
      pageJson: { name: 'Money', connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs', 'lib/h.mjs'] }, programs: { 'run.mjs': 'x', 'lib/h.mjs': 'export {}' } });
    const cp = await versions.checkpoint('p', 'before', { full: true, pinned: true }); if (!cp.ok) throw new Error('cp');
    await expect(swapPackage({ pageDir, files: pkg.files, record: { ...oldRecord, contentId: pkg.contentId }, checkpointAt: String(cp.at) })).rejects.toThrow(/link/);
    expect(await fs.readdir(outside)).toEqual([]);
  });
  it('Put back of a restore point does not write through it either', async () => {
    const outside = path.join(root, 'elsewhere2'); await fs.mkdir(outside, { recursive: true });
    const prog = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 1, pageHtml: '<h1>h</h1>', pageJson: { name: 'Money', connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs', 'lib/h.mjs'] }, programs: { 'run.mjs': 'run', 'lib/h.mjs': 'export {}' } });
    await fs.mkdir(path.join(pageDir, 'lib')); for (const f of prog.files) await fs.writeFile(path.join(pageDir, f.path), f.bytes);
    const cp = await versions.checkpoint('p', 'before', { full: true, pinned: true }); if (!cp.ok) throw new Error('cp');
    await fs.rm(path.join(pageDir, 'lib'), { recursive: true }); await fs.symlink(outside, path.join(pageDir, 'lib'));
    expect(await versions.restorePinned('p', cp.at)).toMatchObject({ ok: false });
    expect(await fs.readdir(outside)).toEqual([]);
  });
});
