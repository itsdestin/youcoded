// pages sharing task 15: a page that comes inside a Plugin. The plugin's folder is NOT copied raw: it goes through
// the same builder as a shared page, so the same refusals apply (links, dot-files, oversize, missing programs) and
// its content id equals the id of the same files shared on their own. Pages only ever READS the plugin folder.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPackage, parsePackage } from '../src/main/pages/sharing/package-format';
import { findPluginPages, buildPluginPage, stagePluginPage, pluginPageContentId, pluginIdentity, pickPluginDir } from '../src/main/pages/sharing/page-parts';
import { CapabilityStore, type StagedInspection } from '../src/main/pages/sharing/page-inspect';
import { addPage } from '../src/main/pages/sharing/page-install';
import { readRecord } from '../src/main/pages/sharing/share-record';

let root: string; let plugin: string; let staging: string;
const put = (rel: string, body: string | Buffer) => fs.mkdir(path.dirname(path.join(plugin, rel)), { recursive: true }).then(() => fs.writeFile(path.join(plugin, rel), body));
const json = { name: 'Budget', connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }], programFiles: ['run.mjs'] };
const build = (part = 'budget') => buildPluginPage({ pluginId: 'finance-pack', pluginDir: plugin, part, stagingRoot: staging });
async function tree(dir: string): Promise<string> {
  const out: string[] = [];
  const walk = async (d: string) => { for (const e of (await fs.readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); if (e.isDirectory()) await walk(f); else out.push(`${path.relative(dir, f)}:${(await fs.readFile(f)).toString('base64')}`); } };
  await walk(dir); return out.join('\n');
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'parts-'));
  plugin = path.join(root, 'plugins', 'finance-pack'); staging = path.join(root, 'staging');
  await put('plugin.json', '{"name":"finance-pack"}');
  await put('pages/budget/page.html', '<h1>Budget</h1>'); await put('pages/budget/page.json', JSON.stringify(json)); await put('pages/budget/run.mjs', 'export {}');
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

describe('finding pages inside installed plugins', () => {
  it('lists each folder under pages/ that has a page.html and page.json, with the plugin it came with', async () => {
    await put('pages/notes-only/readme.txt', 'x'); await put('pages/.hidden/page.html', 'x'); await put('pages/.hidden/page.json', '{}');
    await put('pages/second/page.html', 'x'); await put('pages/second/page.json', '{"name":"S"}');
    expect(await findPluginPages([plugin])).toEqual([{ pluginId: 'finance-pack', part: 'budget' }, { pluginId: 'finance-pack', part: 'second' }]);
  });
  it('skips a pages folder that is itself a link, and plugins with no pages', async () => {
    const other = path.join(root, 'plugins', 'empty'); await fs.mkdir(other, { recursive: true });
    const linked = path.join(root, 'plugins', 'linked'); await fs.mkdir(linked, { recursive: true });
    symlinkSync(path.join(plugin, 'pages'), path.join(linked, 'pages'));
    expect(await findPluginPages([other, linked])).toEqual([]);
  });
});

describe('building a page from a plugin folder', () => {
  it('produces a valid package whose content id equals the same files shared on their own (T-6)', async () => {
    const r = await build();
    if (!r.ok) throw new Error(r.message);
    const standalone = buildPackage({ id: 'budget-aaaaaa', name: 'Budget', version: 1, pageHtml: '<h1>Budget</h1>', pageJson: { ...json }, programs: { 'run.mjs': 'export {}' } });
    expect(r.contentId).toBe(standalone.contentId);
    expect(parsePackage(r.bytes).contentId).toBe(r.contentId);
  });

  it('gives the same package id every time, shaped like any other, and different ones for different pages', async () => {
    const a = await build(); const b = await build();
    if (!a.ok || !b.ok) throw new Error('build');
    expect(a.packageId).toBe(b.packageId);
    expect(a.packageId).toMatch(/^budget-[a-z0-9]{6}$/);
    await put('pages/second/page.html', 'x'); await put('pages/second/page.json', '{"name":"Budget"}');
    const c = await build('second'); if (!c.ok) throw new Error('c');
    expect(c.packageId).not.toBe(a.packageId);
  });

  it('keeps the same package id when the author renames the page, so its update is still the same page', async () => {
    const before = await build(); if (!before.ok) throw new Error('before');
    await put('pages/budget/page.json', JSON.stringify({ ...json, name: 'Budget Tracker Deluxe' }));
    const after = await build(); if (!after.ok) throw new Error('after');
    expect(after.packageId).toBe(before.packageId);
  });

  it('never writes into the plugin folder', async () => {
    const before = await tree(plugin);
    await build(); await build();
    expect(await tree(plugin)).toBe(before);
  });

  it('refuses a page.html that is a link (it could point at a file outside the plugin)', async () => {
    await fs.rm(path.join(plugin, 'pages/budget/page.html')); await fs.writeFile(path.join(root, 'secret.txt'), 'secret');
    symlinkSync(path.join(root, 'secret.txt'), path.join(plugin, 'pages/budget/page.html'));
    expect(await build()).toMatchObject({ ok: false, code: 'NOT_PLAIN' });
  });
  it('refuses a program that is a link', async () => {
    await fs.rm(path.join(plugin, 'pages/budget/run.mjs')); await fs.writeFile(path.join(root, 'outside.mjs'), 'x');
    symlinkSync(path.join(root, 'outside.mjs'), path.join(plugin, 'pages/budget/run.mjs'));
    expect(await build()).toMatchObject({ ok: false, code: 'NOT_PLAIN' });
  });
  it('refuses a program list naming a dot-file', async () => {
    await put('pages/budget/.hidden.mjs', 'x'); await put('pages/budget/page.json', JSON.stringify({ ...json, programFiles: ['run.mjs', '.hidden.mjs'] }));
    expect(await build()).toMatchObject({ ok: false, code: 'PROGRAM_FILES' });
  });
  it('refuses an oversize program', async () => {
    await put('pages/budget/run.mjs', Buffer.alloc(5 * 1024 * 1024 + 1, 97));
    expect(await build()).toMatchObject({ ok: false, code: 'PROGRAM_FILES' });
  });
  it('refuses a program that is listed but missing', async () => {
    await fs.rm(path.join(plugin, 'pages/budget/run.mjs'));
    expect(await build()).toMatchObject({ ok: false, code: 'PROGRAM_FILES' });
  });
  it('refuses a program line whose file is not in the declared list, and a page.html over 5 MB', async () => {
    await put('pages/budget/page.json', JSON.stringify({ ...json, programFiles: ['other.mjs'] })); await put('pages/budget/other.mjs', 'x');
    expect(await build()).toMatchObject({ ok: false, code: 'PROGRAM_FILES' });
    await put('pages/budget/page.json', JSON.stringify(json)); await put('pages/budget/page.html', Buffer.alloc(5 * 1024 * 1024 + 1, 97));
    expect(await build()).toMatchObject({ ok: false });
  });
  it('a folder that is not a page is said to be so', async () => {
    expect(await build('nothing-here')).toMatchObject({ ok: false, code: 'NO_PAGE' });
    expect(await build('../budget')).toMatchObject({ ok: false, code: 'NO_PAGE' });
  });
  it('leaves nothing in the staging area afterwards', async () => {
    await build();
    expect(await fs.readdir(staging).catch(() => [])).toEqual([]);
  });
});

describe('taking the page: it goes through the ordinary Add', () => {
  it('lands in the library as origin "catalog" with the plugin as its source, and the plugin folder is untouched', async () => {
    const inspections = new CapabilityStore<StagedInspection>(60_000);
    const before = await tree(plugin);
    const staged = await stagePluginPage({ inspections, pluginId: 'finance-pack', pluginDir: plugin, part: 'budget', stagingRoot: staging, owner: 'door' });
    if (!staged.ok) throw new Error(staged.message);
    const pagesDir = path.join(root, 'Personal', 'Pages'); await fs.mkdir(pagesDir, { recursive: true });
    const r = await addPage({ inspections, pagesDir: () => pagesDir, userDataDir: () => path.join(root, 'userData'), automationModel: () => ({ name: 'S', runsOn: { runtime: 'claude', modelId: 'sonnet' }, subscription: true }) }, { inspectId: staged.inspectId, owner: 'door', mode: 'add' });
    expect(await readRecord(r.dir)).toMatchObject({ origin: 'catalog', source: { kind: 'plugin', pluginId: 'finance-pack', part: 'budget' }, packageId: staged.packageId });
    expect(await tree(plugin)).toBe(before);
  });
});

describe('the update check for plugin pages', () => {
  it('reports the content id of the folder as the installed plugin now has it, or null when it is gone', async () => {
    const built = await build(); if (!built.ok) throw new Error('b');
    expect(await pluginPageContentId({ pluginDir: plugin, part: 'budget', stagingRoot: staging })).toBe(built.contentId);
    await put('pages/budget/page.html', '<h1>Budget 2</h1>');
    expect(await pluginPageContentId({ pluginDir: plugin, part: 'budget', stagingRoot: staging })).not.toBe(built.contentId);
    expect(await pluginPageContentId({ pluginDir: plugin, part: 'gone', stagingRoot: staging })).toBeNull();
  });
});

describe('which plugin is meant', () => {
  it('names a plugin by its manifest, not by its folder name', async () => {
    const dir = path.join(root, 'plugins', 'some-folder'); await fs.mkdir(path.join(dir, '.claude-plugin'), { recursive: true });
    await fs.writeFile(path.join(dir, '.claude-plugin', 'plugin.json'), '{"name":"real-name"}');
    expect(await pluginIdentity(dir)).toBe('real-name');
    expect(await pluginIdentity(path.join(root, 'plugins', 'no-manifest'))).toBe('no-manifest');
  });
  it('finds the one plugin with that identity; two folders sharing a name do not get mixed up, and a clash finds none', async () => {
    const a = path.join(root, 'cache', 'pack'); const b = path.join(root, 'market', 'pack');
    for (const [d, n] of [[a, 'pack-one'], [b, 'pack-two']] as const) { await fs.mkdir(d, { recursive: true }); await fs.writeFile(path.join(d, 'plugin.json'), JSON.stringify({ name: n })); }
    expect(await pickPluginDir([a, b], 'pack-two')).toBe(b);
    expect(await pickPluginDir([a, b], 'pack-one')).toBe(a);
    await fs.writeFile(path.join(b, 'plugin.json'), '{"name":"pack-one"}');
    expect(await pickPluginDir([a, b], 'pack-one')).toBeNull();
    expect(await pickPluginDir([a, b], 'nothing')).toBeNull();
  });
});
