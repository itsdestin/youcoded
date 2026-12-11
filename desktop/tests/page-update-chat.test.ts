// pages sharing task 14: "Update and keep my changes". The new version goes in, the page's assistant is asked in
// its chat to carry the person's changes over, and plain code (never the assistant) decides whether the result may
// be kept. The promises: a restore point exists before any file changes and cannot be evicted until the person says
// "Keep this version"; the message names the three folders (received, mine, new); a widened connection or a changed
// shared program blocks "Keep this version"; "Put back" returns the person's page and record.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PageVersions, MAX_PINNED } from '../src/main/pages/page-versions';
import { buildPackage } from '../src/main/pages/sharing/package-format';
import { baseDirFor } from '../src/main/pages/sharing/page-install';
import { readRecord, writeRecord, type ShareRecord } from '../src/main/pages/sharing/share-record';
import { startKeepChanges, checkAfterTurn, acceptKeepChanges, putBackKeepChanges, pendingKeepChanges, type ChatDeps } from '../src/main/pages/sharing/page-update-chat';

const ID = 'personal:board';
const V1 = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 1, pageHtml: '<h1>one</h1>', pageMd: 'notes one',
  pageJson: { name: 'Money', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs'] }, programs: { 'run.mjs': 'run one' } });
const V2 = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 2, pageHtml: '<h1>two</h1>', pageMd: 'notes two',
  pageJson: { name: 'Money', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }, { id: 'ping', kind: 'open' }], programFiles: ['run.mjs'] }, programs: { 'run.mjs': 'run two' } });

let root: string; let dir: string; let userData: string; let versions: PageVersions; let deps: ChatDeps; let serve: { bytes: Buffer };
const rec1: ShareRecord = { v: 1, packageId: 'money-3f9a2c', origin: 'link', source: { kind: 'gist', id: 'a'.repeat(32), owner: 'sam' }, contentId: V1.contentId, displayVersion: 1 };
const read = (rel: string, d = dir) => fs.readFile(path.join(d, rel), 'utf8');

async function install(withBase = true) {
  await fs.mkdir(dir, { recursive: true });
  for (const f of V1.files) await fs.writeFile(path.join(dir, f.path), f.bytes);
  await fs.writeFile(path.join(dir, 'data.json'), '{"data":{"mine":1}}');
  await writeRecord(dir, rec1);
  if (withBase) { const b = baseDirFor(userData, ID); await fs.mkdir(b, { recursive: true }); await fs.writeFile(path.join(b, 'package.page'), V1.bytes); }
  // the person's own changes: a page edit, a program edit, an added connection of their own
  await fs.writeFile(path.join(dir, 'page.html'), '<h1>mine</h1>');
  await fs.writeFile(path.join(dir, 'run.mjs'), 'run MINE');
  await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Money', connections: [{ id: 'work', kind: 'program', file: 'run.mjs' }, { id: 'mine', kind: 'open' }], programFiles: ['run.mjs'] }));
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'update-chat-'));
  dir = path.join(root, 'Pages', 'board'); userData = path.join(root, 'userData');
  versions = new PageVersions({ root: () => root, pageDir: async () => dir });
  serve = V2;
  deps = { fetchPackage: async () => serve, versions, userDataDir: () => userData, appVersion: '1.3.0' };
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

describe('starting: restore point first, new version in, a message for the assistant', () => {
  it('has the restore point (waiting for acceptance) BEFORE any page file changes', async () => {
    await install();
    let before: unknown;
    await startKeepChanges({ ...deps, swapHooks: { after: async (s) => { if (s === 'pending') before = { pinned: await versions.listPinned(ID), html: await read('page.html') }; } } }, { pageId: ID, pageDir: dir });
    expect(before).toMatchObject({ pinned: [{ awaiting: true }], html: '<h1>mine</h1>' });
  });

  it('puts the new version in as the new base, keeps data.json, and writes the new record', async () => {
    await install();
    const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    expect(r).toMatchObject({ ok: true });
    expect(await read('page.html')).toBe('<h1>two</h1>');
    expect(await read('data.json')).toBe('{"data":{"mine":1}}');
    expect((await readRecord(dir))).toMatchObject({ contentId: V2.contentId, displayVersion: 2 });
  });

  it('the message carries three folders: the version first received, the person\'s own, the new one', async () => {
    await install();
    const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    if (!r.ok) throw new Error(r.message);
    expect(r.message).toContain('Re-apply the changes I had made on top of the new version');
    for (const f of [r.folders.base!, r.folders.mine, r.folders.new]) expect(r.message).toContain(f);
    expect(await read('page.html', r.folders.base!)).toBe('<h1>one</h1>');
    expect(await read('page.html', r.folders.mine)).toBe('<h1>mine</h1>');
    expect(await read('run.mjs', r.folders.mine)).toBe('run MINE');
    expect(await read('page.html', r.folders.new)).toBe('<h1>two</h1>');
  });

  it('without the first-received copy the message says so and asks for a direct comparison', async () => {
    await install(false);
    const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    if (!r.ok) throw new Error(r.message);
    expect(r.folders.base).toBeUndefined();
    expect(r.message).toMatch(/no copy of the version I first received/i);
    expect(r.message).toMatch(/compare/i);
  });

  it('the restore point survives many other accepted points (it cannot be evicted before acceptance)', async () => {
    await install();
    const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    if (!r.ok) throw new Error(r.message);
    for (let i = 0; i < MAX_PINNED + 2; i++) { await fs.writeFile(path.join(dir, 'page.html'), `<h1>${i}</h1>`); const c = await versions.checkpoint(ID, 'x' + i, { full: true, pinned: true }); if (c.ok) await versions.acceptPinned(ID, c.at); }
    expect((await versions.listPinned(ID)).some((v) => v.at === r.restoreAt && v.awaiting)).toBe(true);
  });

  it('a copy that is not changed has nothing to keep: say so, and change nothing', async () => {
    await install();
    await fs.writeFile(path.join(dir, 'page.html'), V1.files.find((f) => f.path === 'page.html')!.bytes);
    await fs.writeFile(path.join(dir, 'run.mjs'), 'run one');
    await fs.writeFile(path.join(dir, 'page.json'), V1.files.find((f) => f.path === 'page.json')!.bytes);
    expect(await startKeepChanges(deps, { pageId: ID, pageDir: dir })).toMatchObject({ ok: false, code: 'NOT_CHANGED' });
    expect(await read('page.html')).toBe('<h1>one</h1>');
  });

  it('a source that cannot be fetched changes nothing and creates no restore point', async () => {
    await install();
    deps.fetchPackage = async () => { throw new Error('offline'); };
    expect(await startKeepChanges(deps, { pageId: ID, pageDir: dir })).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(await read('page.html')).toBe('<h1>mine</h1>');
    expect(await versions.listPinned(ID)).toEqual([]);
  });

  it('is remembered, so the "Keep this version" banner can come back after a restart', async () => {
    await install();
    const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    if (!r.ok) throw new Error(r.message);
    expect(await pendingKeepChanges(deps, ID)).toMatchObject({ restoreAt: r.restoreAt });
    expect(await pendingKeepChanges(deps, 'personal:other')).toBeNull();
  });
});

describe('after each assistant turn: plain checks decide whether the result may be kept', () => {
  async function started() { await install(); const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir }); if (!r.ok) throw new Error(r.message); return r; }
  const putJson = (o: unknown) => fs.writeFile(path.join(dir, 'page.json'), JSON.stringify(o));
  const base = { name: 'Money', programFiles: ['run.mjs'] };
  const work = { id: 'work', kind: 'program', file: 'run.mjs' };
  const ping = { id: 'ping', kind: 'open' };
  const check = () => checkAfterTurn(deps, { pageId: ID, pageDir: dir });

  it('passes for the new package as it arrived', async () => {
    await started();
    expect(await check()).toMatchObject({ ok: true, problems: [] });
  });

  it('passes when the assistant brought back a connection that was already in the person\'s own copy', async () => {
    await started();
    await putJson({ ...base, connections: [work, ping, { id: 'mine', kind: 'open' }] });
    expect((await check()).ok).toBe(true);
  });

  it('blocks a connection nobody had: not in the new version, not in the person\'s copy', async () => {
    await started();
    await putJson({ ...base, connections: [work, ping, { id: 'sneaky', kind: 'open' }] });
    const r = await check();
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/connection/i);
  });

  it('blocks a widened version of a connection the new version has', async () => {
    await started();
    await putJson({ ...base, connections: [work, { id: 'ping', kind: 'open', extra: 'wider' }] });
    expect((await check()).ok).toBe(false);
  });

  it('blocks removing a connection the new version needs', async () => {
    await started();
    await putJson({ ...base, connections: [work] });
    expect((await check()).ok).toBe(false);
  });

  it('blocks a shared program the assistant changed, and the program list', async () => {
    await started();
    await fs.writeFile(path.join(dir, 'run.mjs'), 'run two but edited');
    const r = await check();
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/program/i);
    await fs.writeFile(path.join(dir, 'run.mjs'), 'run two');
    await fs.writeFile(path.join(dir, 'extra.mjs'), 'x');
    await putJson({ ...base, programFiles: ['run.mjs', 'extra.mjs'], connections: [work, ping] });
    expect((await check()).ok).toBe(false);
  });

  it('blocks a page.json that does not parse, and a programs list naming a missing or unsafe file', async () => {
    await started();
    await fs.writeFile(path.join(dir, 'page.json'), '{ not json');
    expect((await check()).ok).toBe(false);
    await putJson({ name: 'Money', programFiles: ['run.mjs', '../evil.mjs'], connections: [work, ping] });
    expect((await check()).ok).toBe(false);
  });

  it('lists the person\'s program edits as not carried over, since a shared program may not be edited', async () => {
    await started();
    expect(await check()).toMatchObject({ ok: true, notCarriedOver: ['run.mjs'] });
  });
});

describe('Keep this version, and Put back', () => {
  async function started() { await install(); const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir }); if (!r.ok) throw new Error(r.message); return r; }

  it('Keep this version is refused while the checks fail, and the restore point stays waiting', async () => {
    const r = await started();
    await fs.writeFile(path.join(dir, 'run.mjs'), 'tampered');
    expect(await acceptKeepChanges(deps, { pageId: ID, pageDir: dir })).toMatchObject({ ok: false });
    expect((await versions.listPinned(ID)).find((v) => v.at === r.restoreAt)?.awaiting).toBe(true);
  });

  it('Keep this version releases the restore point and clears the working folders', async () => {
    const r = await started();
    expect(await acceptKeepChanges(deps, { pageId: ID, pageDir: dir })).toMatchObject({ ok: true });
    expect((await versions.listPinned(ID)).find((v) => v.at === r.restoreAt)?.awaiting).toBe(false);
    await expect(fs.stat(r.folders.new)).rejects.toBeTruthy();
    expect(await pendingKeepChanges(deps, ID)).toBeNull();
  });

  it('Put back returns the person\'s files, their program, their record, and never their entries', async () => {
    await started();
    await fs.writeFile(path.join(dir, 'data.json'), '{"data":{"mine":2}}');
    expect(await putBackKeepChanges(deps, { pageId: ID, pageDir: dir })).toMatchObject({ ok: true });
    expect(await read('page.html')).toBe('<h1>mine</h1>');
    expect(await read('run.mjs')).toBe('run MINE');
    expect(await read('data.json')).toBe('{"data":{"mine":2}}');
    expect(await readRecord(dir)).toEqual(rec1);
    expect(await pendingKeepChanges(deps, ID)).toBeNull();
  });
});

describe('keep my changes: the way back exists before the page changes', () => {
  it('if the waiting-update note cannot be written, the page is left exactly as it was', async () => {
    await install();
    const real = fs.writeFile.bind(fs);
    const spy = vi.spyOn(fs, 'writeFile').mockImplementation(((p: unknown, ...rest: unknown[]) => (String(p).endsWith('meta.json') ? Promise.reject(new Error('power cut')) : (real as (...a: unknown[]) => Promise<void>)(p, ...rest))) as typeof fs.writeFile);
    try { await expect(startKeepChanges(deps, { pageId: ID, pageDir: dir })).rejects.toThrow(); } finally { spy.mockRestore(); }
    expect(await read('page.html')).toBe('<h1>mine</h1>');
    expect((await readRecord(dir))?.contentId).toBe(V1.contentId);
    expect(await pendingKeepChanges(deps, ID)).toBeNull();
  });
  it('a second start while one update waits is refused and leaves the first one\'s folders alone', async () => {
    await install();
    const first = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    if (!first.ok) throw new Error(first.message);
    const second = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    expect(second).toMatchObject({ ok: false, code: 'KEEP_PENDING' });
    expect(await read('page.html', first.folders.mine)).toBe('<h1>mine</h1>');
    expect(await pendingKeepChanges(deps, ID)).toMatchObject({ restoreAt: first.restoreAt });
  });
  it('Put back also returns the received-copy of the old version, so a later start tells the truth about "first received"', async () => {
    await install();
    const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    if (!r.ok) throw new Error(r.message);
    expect(await putBackKeepChanges(deps, { pageId: ID, pageDir: dir })).toMatchObject({ ok: true });
    expect(await fs.readFile(path.join(baseDirFor(userData, ID), 'package.page'))).toEqual(V1.bytes);
  });
  it('Put back with no received copy before does not leave the new version standing as the first received', async () => {
    await install(false);
    const r = await startKeepChanges(deps, { pageId: ID, pageDir: dir });
    if (!r.ok) throw new Error(r.message);
    await putBackKeepChanges(deps, { pageId: ID, pageDir: dir });
    await expect(fs.access(path.join(baseDirFor(userData, ID), 'package.page'))).rejects.toThrow();
  });
});
