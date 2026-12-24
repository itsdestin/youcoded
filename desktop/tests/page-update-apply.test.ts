// pages sharing task 13: applying an update to a page you added (Update / Replace / Keep mine). The promises:
// an untouched copy updates in one step, a changed one never does without the person choosing Replace; nothing
// of the person's (their entries, their own files) is touched; whatever the update adds or changes asks again;
// the record is written last; and while files and record disagree nothing is applied ("Syncing").
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { PageConnectionsStore } from '../src/main/pages/connections-store';
import { initPagesService } from '../src/main/pages/pages-service';
import { buildPackage } from '../src/main/pages/sharing/package-format';
import { baseDirFor } from '../src/main/pages/sharing/page-install';
import { readRecord, writeRecord, type ShareRecord } from '../src/main/pages/sharing/share-record';
import { applyUpdate, copyStatus, type ApplyDeps } from '../src/main/pages/sharing/page-update-apply';
import { recoverSwap } from '../src/main/pages/sharing/page-swap';

const ID = 'personal:board';
const V1 = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 1, pageHtml: '<h1>one</h1>', pageMd: 'notes one',
  pageJson: { name: 'Money', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs', 'old-helper.mjs'] },
  programs: { 'run.mjs': 'run one', 'old-helper.mjs': 'helper one' } });
const V2 = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 2, pageHtml: '<h1>two</h1>',
  pageJson: { name: 'Money', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }, { id: 'extra', kind: 'program', file: 'extra.mjs' }], programFiles: ['run.mjs', 'extra.mjs'] },
  programs: { 'run.mjs': 'run two', 'extra.mjs': 'extra two' } });
// V2 with the same program lines as V1 and the same program, only the page changes
const V2SAME = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 2, pageHtml: '<h1>two</h1>',
  pageJson: { name: 'Money', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs', 'old-helper.mjs'] },
  programs: { 'run.mjs': 'run one', 'old-helper.mjs': 'helper one' } });

let root: string; let personal: string; let userData: string; let dir: string;
let service: ReturnType<typeof initPagesService>;
const rec1: ShareRecord = { v: 1, packageId: 'money-3f9a2c', origin: 'catalog', source: { kind: 'catalog', id: 'money-3f9a2c' }, contentId: V1.contentId, displayVersion: 1 };
const read = (rel: string) => fs.readFile(path.join(dir, rel), 'utf8');
const names = async () => (await fs.readdir(dir)).sort();
let serve: { bytes: Buffer } | Error;
let apply: ApplyDeps;

async function install(pkg = V1, record: ShareRecord = rec1) {
  await fs.mkdir(dir, { recursive: true });
  for (const f of pkg.files) await fs.writeFile(path.join(dir, f.path), f.bytes);
  await fs.writeFile(path.join(dir, 'data.json'), '{"savedAt":1,"data":{"mine":1}}');
  await fs.writeFile(path.join(dir, 'my-photo.png'), 'person file');
  await writeRecord(dir, record);
  const base = baseDirFor(userData, ID);
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(path.join(base, 'package.page'), pkg.bytes);
}
const listedLine = async (id: string) => (await service.listAndWatch())[0].connections!.find((c) => c.id === id)!;
const run = (choice: 'update' | 'replace' | 'keep-mine', extra: Record<string, unknown> = {}) => applyUpdate(apply, { pageId: ID, pageDir: dir, choice, ...extra });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'update-apply-'));
  personal = path.join(root, 'Personal'); userData = path.join(root, 'userData'); dir = path.join(personal, 'Pages', 'board');
  service = initPagesService({
    personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'),
    connections: new PageConnectionsStore(userData, new SecretsStore(userData, getSecretStorage())),
    broadcast: () => {}, fetchImpl: vi.fn() as unknown as typeof fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  serve = V2;
  apply = {
    fetchPackage: async () => { if (serve instanceof Error) throw serve; return serve; },
    versions: service.versions, userDataDir: () => userData, appVersion: '1.3.0',
  };
});
afterEach(() => { service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

describe('update on an untouched copy', () => {
  it('swaps in the new package, removes only the old package files that were dropped, never touches entries or the person\'s files', async () => {
    await install();
    const r = await run('update');
    expect(r).toMatchObject({ ok: true, contentId: V2.contentId, displayVersion: 2 });
    expect(await names()).toEqual(['.share', 'data.json', 'extra.mjs', 'my-photo.png', 'page.html', 'page.json', 'run.mjs']);
    expect(await read('page.html')).toBe('<h1>two</h1>');
    expect(await read('data.json')).toBe('{"savedAt":1,"data":{"mine":1}}');
    expect(await read('my-photo.png')).toBe('person file');
  });

  it('writes the record last: new content id, no marker, same source and install time kept', async () => {
    await install();
    await run('update');
    expect(await readRecord(dir)).toEqual({ ...rec1, contentId: V2.contentId, displayVersion: 2 });
  });

  it('saves a restore point first and releases it, so Put back returns the old program and helper', async () => {
    await install();
    await run('update');
    const [pin] = await service.versions.listPinned(ID);
    expect(pin).toMatchObject({ awaiting: false });
    await service.versions.restorePinned(ID, pin.at);
    expect(await read('old-helper.mjs')).toBe('helper one');
    expect(await read('run.mjs')).toBe('run one');
    expect(await names()).not.toContain('extra.mjs');
  });

  it('keeps the received package as the new base copy', async () => {
    await install();
    await run('update');
    expect((await fs.readFile(path.join(baseDirFor(userData, ID), 'package.page'))).equals(V2.bytes)).toBe(true);
  });

  it('asks again for whatever the update changed or added, and keeps what it left alone', async () => {
    await install();
    expect((await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] })).ok).toBe(true);
    // approve takes only the listed lines; the page now has just "work"
    expect(await listedLine('work')).toMatchObject({ approved: true });
    await run('update');
    expect(await listedLine('work')).toMatchObject({ approved: false }); // its program changed
    expect(await listedLine('extra')).toMatchObject({ approved: false }); // brand new
  });

  // The page is what talks to its program, and someone else wrote the new one: it asks again.
  it('a page-only update from someone else asks for the program again', async () => {
    await install();
    expect((await service.approve(ID, {}, { remote: false, acknowledgedPrograms: ['work'] })).ok).toBe(true);
    serve = V2SAME;
    expect((await run('update')).ok).toBe(true);
    expect(await listedLine('work')).toMatchObject({ approved: false });
  });

  // The page chat then asks "The notes for the assistant changed", not as if the page were new.
  it('remembers which notes were last answered when an update brings different ones', async () => {
    await install(V2SAME, { ...rec1, contentId: V2SAME.contentId, notes: 'allowed', notesHash: 'sha256:the-ones-read' });
    serve = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 3, pageHtml: '<h1>three</h1>', pageMd: 'new notes', pageJson: { name: 'Money' }, programs: {} });
    await run('update');
    expect(await readRecord(dir)).toMatchObject({ notes: 'withheld', notesHash: 'sha256:the-ones-read' });
  });

  it('a page.md that arrives with an update stays withheld from the assistant until allowed', async () => {
    await install(V2SAME, { ...rec1, contentId: V2SAME.contentId });
    const V3 = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 3, pageHtml: '<h1>three</h1>', pageMd: 'new notes',
      pageJson: { name: 'Money', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs', 'old-helper.mjs'] },
      programs: { 'run.mjs': 'run one', 'old-helper.mjs': 'helper one' } });
    serve = V3;
    await run('update');
    expect((await readRecord(dir))?.notes).toBe('withheld');
  });
});

describe('update on a changed copy', () => {
  it('Update refuses (the person must choose), and changes nothing', async () => {
    await install();
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>mine</h1>');
    expect(await run('update')).toMatchObject({ ok: false, code: 'CHANGED' });
    expect(await read('page.html')).toBe('<h1>mine</h1>');
    expect((await readRecord(dir))?.contentId).toBe(V1.contentId);
  });

  it('Replace puts the new one in and the person\'s version stays one Put back away', async () => {
    await install();
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>mine</h1>');
    expect(await run('replace')).toMatchObject({ ok: true });
    expect(await read('page.html')).toBe('<h1>two</h1>');
    const [pin] = await service.versions.listPinned(ID);
    await service.versions.restorePinned(ID, pin.at);
    expect(await read('page.html')).toBe('<h1>mine</h1>');
  });

  it('Replace and Update leave the person\'s version in the page\'s ordinary Versions list, where Put back reaches it', async () => {
    await install();
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>MY OWN WORK</h1>');
    await fs.writeFile(path.join(dir, 'page.md'), 'notes the assistant kept current');
    expect(await run('replace')).toMatchObject({ ok: true });
    const listed = await service.versions.list(ID);
    expect(listed).toHaveLength(1);
    expect(listed[0].label).toBe('Before an update');
    expect(await service.versions.restore(ID, listed[0].at, 'Before putting back')).toEqual({ ok: true });
    expect(await read('page.html')).toBe('<h1>MY OWN WORK</h1>');
    expect(await read('page.md')).toBe('notes the assistant kept current');
  });

  it('a page.md edit alone does not make the copy "changed"', async () => {
    await install();
    await fs.writeFile(path.join(dir, 'page.md'), 'my edited notes');
    expect(await run('update')).toMatchObject({ ok: true });
  });
});

describe('keep mine', () => {
  it('only accepts a content id shaped like one: a path or a huge string is refused and nothing is written', async () => {
    await install();
    for (const bad of ['/etc/passwd', '~/x', 'Z'.repeat(5_000_000), 'sha256:xyz']) {
      expect(await run('keep-mine', { contentId: bad })).toMatchObject({ ok: false, code: 'BAD_CHOICE' });
    }
    expect((await readRecord(dir))?.dismissed).toBeUndefined();
  });
  it('records that version as dismissed and changes no file', async () => {
    await install();
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>mine</h1>');
    expect(await run('keep-mine', { contentId: V2.contentId })).toMatchObject({ ok: true });
    expect(await readRecord(dir)).toEqual({ ...rec1, dismissed: V2.contentId });
    expect(await read('page.html')).toBe('<h1>mine</h1>');
  });
});

describe('Syncing: files and record disagree', () => {
  it('a marker left by another computer or an interrupted swap blocks Update and Replace', async () => {
    await install();
    await writeRecord(dir, { ...rec1, pending: { contentId: V2.contentId, checkpointAt: '1' } });
    expect(await run('update')).toMatchObject({ ok: false, code: 'SYNCING' });
    expect(await run('replace')).toMatchObject({ ok: false, code: 'SYNCING' });
  });

  it('a record that is ahead of the files (another computer updated, these files have not arrived) waits', async () => {
    await install();
    await writeRecord(dir, { ...rec1, contentId: V2.contentId, displayVersion: 2 });
    expect(await copyStatus({ pageDir: dir, record: (await readRecord(dir))!, basePackage: V1.bytes })).toBe('syncing');
    expect(await run('replace')).toMatchObject({ ok: false, code: 'SYNCING' });
    expect(await read('page.html')).toBe('<h1>one</h1>');
  });

  it('classifies untouched, changed and syncing', async () => {
    await install();
    expect(await copyStatus({ pageDir: dir, record: rec1, basePackage: V1.bytes })).toBe('unchanged');
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>mine</h1>');
    expect(await copyStatus({ pageDir: dir, record: rec1, basePackage: V1.bytes })).toBe('changed');
  });
});

describe('what can go wrong is said, and the page stays as it was', () => {
  const unchanged = async () => { expect(await read('page.html')).toBe('<h1>one</h1>'); expect((await readRecord(dir))?.pending).toBeUndefined(); expect(await service.versions.listPinned(ID)).toEqual([]); };

  it('the source cannot be reached', async () => {
    await install(); serve = new Error('offline');
    expect(await run('update')).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    await unchanged();
  });
  it('the source no longer has the page', async () => {
    await install(); serve = Object.assign(new Error('gone'), { code: 'LINK_GONE' });
    expect(await run('update')).toMatchObject({ ok: false, code: 'LINK_GONE' });
    await unchanged();
  });
  it('the bytes are not a page', async () => {
    await install(); serve = { bytes: Buffer.from('nope') };
    expect(await run('update')).toMatchObject({ ok: false, code: 'NOT_A_PAGE' });
    await unchanged();
  });
  it('a different page behind the same source is refused', async () => {
    await install();
    serve = buildPackage({ id: 'other-aaaaaa', name: 'Other', version: 1, pageHtml: 'x', pageJson: { name: 'Other', connections: [] } });
    expect(await run('update')).toMatchObject({ ok: false, code: 'NOT_SAME_PAGE' });
    await unchanged();
  });
  it('the same content is "nothing new"', async () => {
    await install(); serve = V1;
    expect(await run('update')).toMatchObject({ ok: false, code: 'NOTHING_NEW' });
    await unchanged();
  });
  it('a version that needs a newer app is not applied', async () => {
    await install();
    serve = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 2, minApp: '9.0.0', pageHtml: 'x', pageJson: { name: 'Money', connections: [] } });
    expect(await run('update')).toMatchObject({ ok: false, code: 'NEEDS_NEWER_APP' });
    await unchanged();
  });
  it('a copy with no record or a file source cannot be updated', async () => {
    await install(V1, { ...rec1, source: { kind: 'file' } });
    expect(await run('update')).toMatchObject({ ok: false, code: 'NO_SOURCE' });
    await fs.rm(path.join(dir, '.share'), { recursive: true });
    expect(await run('update')).toMatchObject({ ok: false, code: 'NO_RECORD' });
  });
  it('a full restore-point store stops the update before any file changes', async () => {
    await install();
    const { PageVersions } = await import('../src/main/pages/page-versions');
    apply = { ...apply, versions: new PageVersions({ root: () => path.join(root, 'tiny'), pageDir: async () => dir, byteCap: 10 }) };
    expect(await run('update')).toMatchObject({ ok: false, code: 'BYTE_CAP' });
    expect(await read('page.html')).toBe('<h1>one</h1>');
  });
  it('a crash mid-swap is reported, and recovery leaves the page wholly old or new', async () => {
    await install();
    apply = { ...apply, swapHooks: { after: (s) => { if (s === 'moved:1') throw new Error('boom'); } } };
    expect(await run('update')).toMatchObject({ ok: false, code: 'SWAP_FAILED' });
    await recoverSwap(dir, (at) => service.versions.restorePinned(ID, at));
    expect(await read('page.html')).toBe('<h1>one</h1>');
    expect((await readRecord(dir))?.contentId).toBe(V1.contentId);
  });
  it('a swap that fails part way is rolled back at once, says so truthfully, and a second Update then works', async () => {
    await install();
    await service.listAndWatch(); // the page was already listed this run, so listing again does no recovery
    apply = { ...apply, swapHooks: { after: (s) => { if (s === 'moved:1') throw new Error('disk full'); } } };
    const failed = await run('update');
    expect(failed).toMatchObject({ ok: false, code: 'SWAP_FAILED' });
    expect(failed.ok ? '' : failed.message).not.toMatch(/opened again/);
    expect(await read('page.html')).toBe('<h1>one</h1>');
    expect((await readRecord(dir))?.pending).toBeUndefined();
    expect((await readRecord(dir))?.contentId).toBe(V1.contentId);
    apply = { ...apply, swapHooks: undefined };
    expect(await run('update')).toMatchObject({ ok: true });
    expect(await read('page.html')).toBe('<h1>two</h1>');
  });
});
