// pages sharing task 9: Add (staging -> library) and Create your own.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPackage } from '../src/main/pages/sharing/package-format';
import { CapabilityStore, type StagedInspection } from '../src/main/pages/sharing/page-inspect';
import { parsePackage } from '../src/main/pages/sharing/package-format';
import { addPage, AddError, slugify, type InstallDeps } from '../src/main/pages/sharing/page-install';
import { readRecord, pageTrust } from '../src/main/pages/sharing/share-record';

let root: string; let pagesDir: string; let userData: string;
const built = (extra: Record<string, unknown> = {}) => buildPackage({
  id: 'money-3f9a2c', name: 'Sam\'s Budget!', version: 3, pageHtml: '<h1>x</h1>', pageMd: 'notes for the assistant',
  pageJson: { name: 'Money', programFiles: ['run.mjs'], connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }],
    suggestedAutomations: [{ name: 'Weekly check', instruction: 'Look at the page', start: { kind: 'schedule', every: 'day', at: '9:00' } }, { name: 'Second', instruction: 'Other', start: { kind: 'schedule', every: 'weekday', at: '8:30' } }] },
  programs: { 'run.mjs': 'export {}' }, starterData: { bills: [1, 2] }, ...extra,
});
function stage(deps: InstallDeps, b = built(), source: StagedInspection['source'] = { kind: 'gist', id: 'a'.repeat(32), owner: 'sam' }) {
  return deps.inspections.issue('door', { validated: parsePackage(b.bytes), bytes: b.bytes, source, author: 'sam' });
}
let drafts: any[];
const mk = (over: Partial<InstallDeps> = {}): InstallDeps => ({
  inspections: new CapabilityStore<StagedInspection>(60_000),
  pagesDir: (t) => (t.home === 'personal' ? pagesDir : path.join(root, 'proj', 'Pages')),
  userDataDir: () => userData,
  saveAutomationDraft: async (d) => { drafts.push(d); },
  automationModel: () => ({ name: 'Sonnet', runsOn: { runtime: 'claude', modelId: 'sonnet' }, subscription: true }),
  random: () => 'abc123',
  ...over,
});

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'page-install-'));
  pagesDir = path.join(root, 'Personal', 'Pages'); userData = path.join(root, 'userData');
  await fs.mkdir(pagesDir, { recursive: true });
  drafts = [];
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

describe('add: writing the library folder', () => {
  it('writes the package files and a record, under the package id, with the page.md withheld flag', async () => {
    const d = mk();
    const r = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add' });
    expect(r).toMatchObject({ pageId: 'personal:money-3f9a2c', slug: 'money-3f9a2c', notesWithheld: true });
    expect((await fs.readdir(r.dir)).sort()).toEqual(['.share', 'page.html', 'page.json', 'page.md', 'run.mjs', 'data.json'].sort());
    const rec = await readRecord(r.dir);
    expect(rec).toMatchObject({ origin: 'link', source: { kind: 'gist', owner: 'sam' }, displayVersion: 3, notes: 'withheld' });
    expect(rec!.basedOn).toBeUndefined();
  });

  it('records catalog and file origins as such', async () => {
    const d1 = mk();
    const a = await addPage(d1, { inspectId: stage(d1, built(), { kind: 'catalog', id: 'money-3f9a2c' }), owner: 'door', mode: 'add' });
    expect((await readRecord(a.dir))?.origin).toBe('catalog');
    await fs.rm(a.dir, { recursive: true });
    const d2 = mk();
    const b = await addPage(d2, { inspectId: stage(d2, built(), { kind: 'file' }), owner: 'door', mode: 'add' });
    expect(await readRecord(b.dir)).toMatchObject({ origin: 'file', source: { kind: 'file' } });
  });

  // Review 3, finding 13: a page that arrives through a PLUGIN is someone else's, whichever way it is added (no screen reaches this yet; the rule is pinned now).
  it('a page staged from a plugin is written as foreign, in every way it can be added', async () => {
    for (const mode of ['add', 'own', 'second-copy'] as const) {
      const d = mk();
      const first = mode === 'second-copy' ? await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add' }) : null;
      const r = await addPage(d, { inspectId: stage(d, built(), { kind: 'plugin', pluginId: 'some-plugin', part: 'money' }), owner: 'door', mode });
      expect(await pageTrust(r.dir), mode).toEqual({ foreign: true, setHash: true });
      if (first) await fs.rm(first.dir, { recursive: true });
      await fs.rm(r.dir, { recursive: true });
    }
  });

  it('keeps the pristine package as a per-computer base copy', async () => {
    const d = mk(); const b = built();
    const r = await addPage(d, { inspectId: stage(d, b), owner: 'door', mode: 'add' });
    const baseRoot = path.join(userData, 'page-bases');
    const [one] = await fs.readdir(baseRoot);
    expect((await fs.readFile(path.join(baseRoot, one, 'package.page'))).equals(b.bytes)).toBe(true);
    expect(r.dir.startsWith(userData)).toBe(false);
  });

  it('records no approval of any kind (the first open shows the approval card)', async () => {
    const d = mk();
    await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add' });
    await expect(fs.stat(path.join(userData, 'page-connections.json'))).rejects.toBeTruthy();
  });

  it('leaves no folder behind when a write fails part way, not even the temp one', async () => {
    const d = mk();
    const id = stage(d);
    const real = fs.writeFile;
    let n = 0;
    const spy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...a: any[]) => { if (++n === 3) throw new Error('disk full'); return (real as any)(...a); });
    await expect(addPage(d, { inspectId: id, owner: 'door', mode: 'add' })).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    spy.mockRestore();
    expect(await fs.readdir(pagesDir)).toEqual([]);
  });

  it('refuses an inspection that expired or belongs to another door', async () => {
    const d = mk();
    const id = stage(d);
    await expect(addPage(d, { inspectId: id, owner: 'other', mode: 'add' })).rejects.toMatchObject({ code: 'INSPECTION_EXPIRED' });
    await expect(addPage(d, { inspectId: 'nope', owner: 'door', mode: 'add' })).rejects.toBeInstanceOf(AddError);
  });

  it('adds to a project\'s Pages folder with a project page id', async () => {
    const d = mk();
    await fs.mkdir(path.join(root, 'proj', 'Pages'), { recursive: true });
    const r = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add', target: { home: 'project', name: 'Proj', path: path.join(root, 'proj') } });
    expect(r.pageId).toBe('project:Proj:money-3f9a2c');
  });
});

describe('add: starter data', () => {
  it('writes the sent entries as data.json for a new page', async () => {
    const d = mk();
    const r = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add' });
    expect(JSON.parse(await fs.readFile(path.join(r.dir, 'data.json'), 'utf8')).data).toEqual({ bills: [1, 2] });
  });

  it('writes no data.json when the package carries no entries', async () => {
    const d = mk();
    const b = buildPackage({ id: 'money-3f9a2c', name: 'M', version: 1, pageHtml: 'x', pageJson: { name: 'M' } });
    const r = await addPage(d, { inspectId: stage(d, b), owner: 'door', mode: 'add' });
    await expect(fs.stat(path.join(r.dir, 'data.json'))).rejects.toBeTruthy();
  });
});

describe('add: a second copy and the same page twice', () => {
  it('refuses a plain second add, and a second copy takes a -2 folder with the same package id', async () => {
    const d = mk();
    await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add' });
    await expect(addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add' })).rejects.toMatchObject({ code: 'ALREADY_ADDED' });
    const copy = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'second-copy' });
    expect(copy.slug).toBe('money-3f9a2c-2');
    expect(copy.packageId).toBe('money-3f9a2c');
    const third = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'second-copy' });
    expect(third.slug).toBe('money-3f9a2c-3');
  });

  it('keeps a 64-character id inside the slug limit when the -2 is added', async () => {
    const long = 'a'.repeat(57) + '-3f9a2c';
    expect(long.length).toBe(64);
    const b = buildPackage({ id: long, name: 'M', version: 1, pageHtml: 'x', pageJson: { name: 'M' } });
    const d = mk();
    await addPage(d, { inspectId: stage(d, b), owner: 'door', mode: 'add' });
    const copy = await addPage(d, { inspectId: stage(d, b), owner: 'door', mode: 'second-copy' });
    expect(copy.slug.length).toBeLessThanOrEqual(64);
    expect(copy.slug.endsWith('-2')).toBe(true);
  });
});

describe('add: Create your own', () => {
  it('copies under a new id with basedOn, and no source, so it never gets the original\'s updates', async () => {
    const d = mk();
    const r = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'own' });
    expect(r.packageId).toBe('sam-s-budget-abc123');
    expect(r.slug).toBe(r.packageId);
    const rec = await readRecord(r.dir);
    expect(rec).toMatchObject({ origin: 'local', source: null, basedOn: { id: 'money-3f9a2c', version: 3 } });
    // Review 1 #2/#12: still a stranger's code and notes until the first program approval.
    expect(rec!.foreign).toBe(true);
    expect(rec!.notes).toBe('withheld');
    expect(rec!.displayVersion).toBeUndefined();
  });

  it('slugifies odd names to something that fits a folder', () => {
    expect(slugify('  Sam\'s Budget!!  ')).toBe('sam-s-budget');
    expect(slugify('日本語')).toBe('page');
    expect(slugify('a'.repeat(100)).length).toBeLessThanOrEqual(40);
  });
});

describe('add: suggested automations', () => {
  it('a draft that cannot be saved is reported; the page is still added and Add does not fail', async () => {
    const d = mk({ saveAutomationDraft: async () => { throw new Error('disk full'); } });
    const r = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add', tickedAutomations: [0] });
    expect(r.automations).toEqual({ created: [], problems: [expect.stringContaining('Weekly check')] });
  });

  it('creates drafts only for the ticked suggestions, each switched off and linked to the page', async () => {
    const d = mk();
    const r = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'add', tickedAutomations: [1] });
    expect(r.automations.created).toEqual(['Second']);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ name: 'Second', enabled: false, links: [{ kind: 'page', id: 'personal:money-3f9a2c' }] });
  });

  it('creates nothing when none is ticked, and reports a bad number instead of failing', async () => {
    const d = mk();
    const none = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'second-copy' });
    expect(drafts).toEqual([]);
    expect(none.automations.created).toEqual([]);
    const bad = await addPage(d, { inspectId: stage(d), owner: 'door', mode: 'second-copy', tickedAutomations: [9] });
    expect(bad.automations.problems).toHaveLength(1);
  });
});
