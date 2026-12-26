// The store behind window.claude.pages: ids match across devices, conflict copies fold (data by
// savedAt, html remote-wins), main enforces the pin and data caps, a folder without a document is
// not a page.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PagesStore, isUnderPagesDir, slugFromId } from '../src/main/pages/pages-store';
import { INBOX_PAGE_ID, MAX_PAGE_DATA_BYTES, MAX_PINNED_PAGES, OFFICE_PAGE_ID } from '../src/shared/pages-types';
import { AUTOMATIONS_PAGE_ID } from '../src/shared/automation-types';

let root: string;
let personal: string;
let project: string;
let store: PagesStore;

async function writePage(home: string, slug: string, opts: { name?: string; icon?: string; html?: string; customIcon?: unknown } = {}) {
  const dir = path.join(home, 'Pages', slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: opts.name ?? slug, description: 'd', icon: opts.icon ?? 'page', ...(opts.customIcon === undefined ? {} : { customIcon: opts.customIcon }) }));
  await fs.writeFile(path.join(dir, 'page.html'), opts.html ?? '<!doctype html><html><body>hi</body></html>');
  return dir;
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'pages-store-'));
  personal = path.join(root, 'Personal');
  project = path.join(root, 'Projects', 'demo');
  store = new PagesStore({
    personalRoot: () => personal,
    listProjects: async () => [{ name: 'demo', path: project }],
    deviceId: () => 'dev-1',
    localFallbackDir: () => path.join(root, 'local'),
  });
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

// Opening a page used to list the whole library (every page's files) to build one summary.
describe('the cost of a page', () => {
  it('opening one page reads no other page', async () => {
    await writePage(personal, 'one');
    await writePage(personal, 'two');
    await writePage(project, 'three');
    await store.list();
    const read = vi.spyOn(fs, 'readFile');
    const loaded = await store.get('personal:one');
    const touched = read.mock.calls.map((c) => String(c[0])).filter((f) => /[\\/]Pages[\\/](two|three)[\\/]/.test(f));
    read.mockRestore();
    expect(loaded.ok && loaded.page.name).toBe('one');
    expect(touched).toEqual([]);
  });

  it('reading only the saved data does not read the page itself', async () => {
    await writePage(personal, 'one', { html: '<p>a large page</p>' });
    await store.list();
    await store.setData('personal:one', { n: 1 });
    const read = vi.spyOn(fs, 'readFile');
    const answer = await store.getData('personal:one');
    const touched = read.mock.calls.map((c) => String(c[0])).filter((f) => f.endsWith('page.html') || f.endsWith('page.json'));
    read.mockRestore();
    expect(answer).toEqual({ ok: true, page: { data: { n: 1 } } });
    expect(touched).toEqual([]);
    expect(await store.getData('personal:gone')).toMatchObject({ ok: false, failure: { kind: 'missing' } });
  });
});

describe('listing', () => {
  // A half-swapped page (an update cut short) must not be listed while its repair is still running, by anyone.
  it('a second listing waits for a page’s repair instead of reading it half-done', async () => {
    await writePage(personal, 'mid', { name: 'Half swapped' });
    let finish!: () => void;
    const repaired = new Promise<void>((resolve) => { finish = resolve; });
    const started = vi.fn();
    const slow = new PagesStore({
      personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'),
      recoverSwap: async (_id, dir) => {
        started();
        await repaired;
        await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Repaired' }));
      },
    });
    const first = slow.list();
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    const second = slow.list();
    setTimeout(finish, 100);
    expect((await second).map((p) => p.name)).toEqual(['Repaired']);
    expect((await first).map((p) => p.name)).toEqual(['Repaired']);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('opening a page during its repair gets the repaired page, not the half-swapped one', async () => {
    await writePage(personal, 'mid', { html: '<p>half</p>' });
    let finish!: () => void;
    const repaired = new Promise<void>((resolve) => { finish = resolve; });
    let repairing = false;
    const slow: PagesStore = new PagesStore({
      personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'),
      recoverSwap: async (id, dir) => {
        repairing = true;
        expect(await slow.pageDir(id)).toBe(dir); // the repair finds its own page without waiting on itself
        await repaired;
        await fs.writeFile(path.join(dir, 'page.html'), '<p>repaired</p>');
      },
    });
    const listing = slow.list();
    await vi.waitFor(() => expect(repairing).toBe(true));
    const opening = slow.get('personal:mid');
    setTimeout(finish, 100);
    const opened = await opening;
    expect(opened.ok && opened.page.html).toBe('<p>repaired</p>');
    await listing;
  });

  it('carries only validated custom icon geometry through summaries and documents', async () => {
    const customIcon = { version: 1, paths: ['M2 2 L10 10 Z'], color: 'red', title: 'authored' };
    await writePage(personal, 'custom', { icon: 'timer', customIcon });
    const summary = (await store.list()).find((p) => p.id === 'personal:custom')!;
    expect(summary.customIcon).toEqual({ version: 1, paths: ['M2 2 L10 10 Z'] });
    expect(summary.icon).toBe('timer');
    expect(summary).not.toHaveProperty('customIcon.color');
    const loaded = await store.get('personal:custom');
    expect(loaded.ok && loaded.page.customIcon).toEqual({ version: 1, paths: ['M2 2 L10 10 Z'] });
  });

  it('omits malformed or unsupported custom icons while keeping named-icon pages readable', async () => {
    await writePage(personal, 'bad-geometry', { icon: 'notes', customIcon: { version: 1, paths: ['M nope'] } });
    await writePage(personal, 'future-icon', { icon: 'chart', customIcon: { version: 2, paths: ['M1 1'] } });
    for (const slug of ['bad-geometry', 'future-icon']) {
      const summary = (await store.list()).find((p) => p.id === `personal:${slug}`)!;
      expect(summary.icon).toBe(slug === 'bad-geometry' ? 'notes' : 'chart');
      expect(summary).not.toHaveProperty('customIcon');
      const loaded = await store.get(`personal:${slug}`);
      expect(loaded.ok).toBe(true);
      if (loaded.ok) expect(loaded.page).not.toHaveProperty('customIcon');
    }
  });

  it('lists personal and project pages with device-stable ids and stamps from the files', async () => {
    await writePage(personal, 'focus-timer', { name: 'Focus timer', icon: 'timer' });
    await writePage(project, 'paint', { name: 'Paint', icon: 'paint' });
    const pages = await store.list();
    expect(pages.map((p) => p.id).sort()).toEqual(['personal:focus-timer', 'project:demo:paint']);
    const timer = pages.find((p) => p.id === 'personal:focus-timer')!;
    expect(timer.home).toEqual({ kind: 'personal' });
    expect(timer.icon).toBe('timer');
    expect(timer.htmlStamp).toBeGreaterThan(0);
    expect(pages.find((p) => p.id === 'project:demo:paint')!.home).toEqual({ kind: 'project', path: project, name: 'demo' });
  });

  it('ignores a folder with a manifest but no document, an unknown icon falls back to page, and slugs collide case-insensitively', async () => {
    const dir = path.join(personal, 'Pages', 'half');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Half' }));
    await writePage(personal, 'notes', { icon: 'rocket' });
    await writePage(personal, 'Notes');
    const pages = await store.list();
    expect(pages.map((p) => p.id)).not.toContain('personal:half');
    expect(pages.filter((p) => p.id.toLowerCase() === 'personal:notes')).toHaveLength(1);
    expect(pages.find((p) => p.id.toLowerCase() === 'personal:notes')!.icon).toBe('page');
  });
});

describe('get', () => {
  it('returns the document with folded data, and a missing failure for an unknown id', async () => {
    const dir = await writePage(personal, 'planner', { html: '<html><body>plan</body></html>' });
    await fs.writeFile(path.join(dir, 'data.json'), JSON.stringify({ savedAt: '2026-09-17T10:00:00Z', data: { events: 3 } }));
    const r = await store.get('personal:planner');
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.page.html).toContain('plan'); expect(r.page.data).toEqual({ events: 3 }); }
    const miss = await store.get('personal:nope');
    expect(miss.ok).toBe(false);
    if (!miss.ok) expect(miss.failure.kind).toBe('missing');
  });

  it('folds a data.json conflict copy by savedAt (later save wins) and removes the copy', async () => {
    const dir = await writePage(personal, 'planner');
    await fs.writeFile(path.join(dir, 'data.json'), JSON.stringify({ savedAt: '2026-09-17T10:00:00Z', data: 'old' }));
    await fs.writeFile(path.join(dir, 'data (from laptop, 2026-09-17).json'), JSON.stringify({ savedAt: '2026-09-17T11:00:00Z', data: 'new' }));
    const r = await store.get('personal:planner');
    if (r.ok) expect(r.page.data).toBe('new');
    expect((await fs.readdir(dir)).filter((n) => n.includes('from laptop'))).toHaveLength(0);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'data.json'), 'utf8')).data).toBe('new');
  });

  it('keeps a data.json conflict copy when the lock cannot be taken (newer data not lost)', async () => {
    const dir = await writePage(personal, 'planner');
    await fs.writeFile(path.join(dir, 'data.json'), JSON.stringify({ savedAt: '2026-09-17T10:00:00Z', data: 'old' }));
    const copy = path.join(dir, 'data (from laptop, 2026-09-17).json');
    await fs.writeFile(copy, JSON.stringify({ savedAt: '2026-09-17T11:00:00Z', data: 'new' }));
    // Another writer holds the lock, so the fold times out and writes nothing.
    await fs.mkdir(path.join(dir, 'data.json.lock'));
    await store.get('personal:planner');
    await expect(fs.stat(copy)).resolves.toBeTruthy();
    // Lock released: the next read folds it in and removes the copy.
    await fs.rmdir(path.join(dir, 'data.json.lock'));
    const r = await store.get('personal:planner');
    if (r.ok) expect(r.page.data).toBe('new');
    await expect(fs.stat(copy)).rejects.toBeTruthy();
  }, 15000);

  it('keeps the checked-out page.html on a conflict (remote wins) and removes our copy', async () => {
    const dir = await writePage(personal, 'planner', { html: '<html>theirs</html>' });
    await fs.writeFile(path.join(dir, 'page (from laptop, 2026-09-17).html'), '<html>ours</html>');
    const r = await store.get('personal:planner');
    if (r.ok) expect(r.page.html).toBe('<html>theirs</html>');
    expect((await fs.readdir(dir)).filter((n) => n.endsWith('.html'))).toEqual(['page.html']);
  });
});

describe('pins', () => {
  it('writes this device\'s pin file beside the pages and caps pins at MAX_PINNED_PAGES', async () => {
    for (let i = 0; i < MAX_PINNED_PAGES + 1; i++) await writePage(personal, `p${i}`);
    for (let i = 0; i < MAX_PINNED_PAGES + 1; i++) await store.setPinned(`personal:p${i}`, true);
    const pages = await store.list();
    expect(pages.filter((p) => p.pinned)).toHaveLength(MAX_PINNED_PAGES);
    expect(pages.find((p) => p.id === `personal:p${MAX_PINNED_PAGES}`)!.pinned).toBe(false);
    const pinFile = path.join(personal, 'Pages', '.pins', 'dev-1.json');
    expect(JSON.parse(await fs.readFile(pinFile, 'utf8')).pinned).toHaveLength(MAX_PINNED_PAGES);
    await store.setPinned('personal:p0', false);
    expect((await store.list()).find((p) => p.id === 'personal:p0')!.pinned).toBe(false);
  });

  it('falls back to a local file when there is no device id', async () => {
    const local = new PagesStore({
      personalRoot: () => personal, listProjects: async () => [], deviceId: () => null, localFallbackDir: () => path.join(root, 'local'),
    });
    await writePage(personal, 'x');
    await local.setPinned('personal:x', true);
    expect((await local.list())[0].pinned).toBe(true);
    await expect(fs.stat(path.join(root, 'local', 'pages-pins.json'))).resolves.toBeTruthy();
  });
});

describe('data', () => {
  it('keeps a copy of damaged data before saving over it, and will not serve unreadable data as none', async () => {
    const dir = await writePage(personal, 'notes');
    await fs.writeFile(path.join(dir, 'data.json'), '{"data":');
    expect(await store.setData('personal:notes', 2)).toMatchObject({ ok: true });
    // Never beside the file: Pages/ is synced and may be a project's repository.
    expect((await fs.readdir(dir)).filter((n) => n.includes('damaged'))).toEqual([]);
    const kept = (await fs.readdir(path.join(root, 'local'), { recursive: true })).find((n) => n.includes('data.json.damaged-'))!;
    expect(await fs.readFile(path.join(root, 'local', kept), 'utf8')).toBe('{"data":');
    await fs.rm(path.join(dir, 'data.json'));
    await fs.mkdir(path.join(dir, 'data.json'));
    const loaded = await store.get('personal:notes');
    expect(loaded.ok).toBe(false);
    expect(await store.setData('personal:notes', 3)).toMatchObject({ ok: false });
  });

  it('lets the latest edit win, and never gives up on a page it cannot find once', async () => {
    const dir = await writePage(personal, 'notes');
    const first = await store.setData('personal:notes', 'mine', { ageMs: 0 });
    expect(first).toMatchObject({ ok: true });
    const newer = JSON.stringify({ savedAt: new Date(Date.now() + 1000).toISOString(), data: 'theirs' });
    await fs.writeFile(path.join(dir, 'data.json'), newer);
    expect(await store.setData('personal:notes', 'old edit', { ageMs: 60_000 })).toMatchObject({ ok: false, superseded: true });
    expect(await fs.readFile(path.join(dir, 'data.json'), 'utf8')).toBe(newer);
    // A write this caller made itself is not somebody else's newer edit.
    const savedAt = JSON.parse(newer).savedAt;
    expect(await store.setData('personal:notes', 'next', { ageMs: 60_000, after: savedAt })).toMatchObject({ ok: true });
    await fs.rm(path.join(dir, 'page.html'));
    const gone = await store.setData('personal:notes', 1);
    expect(gone).toMatchObject({ ok: false, gone: true });
    expect(gone).not.toHaveProperty('final');
  });

  it('does not let a disk stamp from a fast clock swallow edits', async () => {
    const dir = await writePage(personal, 'notes');
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    await fs.writeFile(path.join(dir, 'data.json'), JSON.stringify({ savedAt: ahead, data: 'synced' }));
    expect(await store.setData('personal:notes', 'mine', { ageMs: 0 })).toMatchObject({ ok: true });
    const stamped = await store.setData('personal:notes', 'again', { ageMs: -3_600_000 });
    expect(stamped.ok && Date.parse(stamped.savedAt!)).toBeLessThanOrEqual(Date.now());
  });

  it('opens data with no `data` key as empty, and keeps a copy before replacing it', async () => {
    const dir = await writePage(personal, 'notes');
    await fs.writeFile(path.join(dir, 'data.json'), '{"items":[1]}');
    const loaded = await store.get('personal:notes');
    expect(loaded.ok && loaded.page.data).toBeNull();
    expect(await store.setData('personal:notes', 2, { ageMs: 0 })).toMatchObject({ ok: true });
    const kept = (await fs.readdir(path.join(root, 'local'), { recursive: true })).find((n) => n.includes('data.json.damaged-'))!;
    expect(await fs.readFile(path.join(root, 'local', kept), 'utf8')).toBe('{"items":[1]}');
  });

  it('dates data that carries no savedAt by the file, so an older pending edit does not replace it', async () => {
    const dir = await writePage(personal, 'notes');
    await fs.writeFile(path.join(dir, 'data.json'), '{"data":"by hand"}');
    expect(await store.setData('personal:notes', 'old edit', { ageMs: 60_000 })).toMatchObject({ ok: false, superseded: true });
  });

  it('writes an envelope with savedAt, refuses over the cap and for an unknown page, and leaves the html stamp alone', async () => {
    const dir = await writePage(personal, 'notes');
    const before = (await store.list())[0].htmlStamp;
    const ok = await store.setData('personal:notes', { a: 1 });
    expect(ok).toMatchObject({ ok: true });
    const env = JSON.parse(await fs.readFile(path.join(dir, 'data.json'), 'utf8'));
    expect(env.data).toEqual({ a: 1 });
    expect(Date.parse(env.savedAt)).toBeGreaterThan(0);
    expect((await store.list())[0].htmlStamp).toBe(before);
    const big = await store.setData('personal:notes', 'x'.repeat(MAX_PAGE_DATA_BYTES + 1));
    expect(big.ok).toBe(false);
    expect((await store.setData('personal:nope', 1)).ok).toBe(false);
  });
});

describe('pages that cannot be read, or would be read twice', () => {
  it('lists a personal page once when the Personal folder is also indexed as a project', async () => {
    await writePage(personal, 'mood');
    const both = new PagesStore({
      personalRoot: () => personal, listProjects: async () => [{ name: 'Personal', path: personal + path.sep }],
      deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'),
    });
    expect((await both.list()).map((p) => p.id)).toEqual(['personal:mood']);
  });

  it('does not open a page on damaged saved data, leaves the file, and opens it empty only after a save says so', async () => {
    const dir = await writePage(personal, 'habits');
    await fs.writeFile(path.join(dir, 'data.json'), '{"savedAt":"2026-01-01","data":{"days":41}');
    expect(await store.get('personal:habits')).toMatchObject({ ok: false, failure: { kind: 'damaged-data' } });
    expect(await store.getData('personal:habits')).toMatchObject({ ok: false, failure: { kind: 'damaged-data' } });
    expect(await fs.readFile(path.join(dir, 'data.json'), 'utf8')).toContain('"days":41');
    expect(await store.setData('personal:habits', null)).toMatchObject({ ok: true });
    const opened = await store.get('personal:habits');
    expect(opened.ok && opened.page.data).toBeNull();
    const kept = (await fs.readdir(path.join(root, 'local'), { recursive: true })).find((n) => n.includes('data.json.damaged-'))!;
    expect(await fs.readFile(path.join(root, 'local', kept), 'utf8')).toContain('"days":41');
  });

  it('keeps a page with a damaged page.json in the list, under its name, and will not open it', async () => {
    const dir = await writePage(personal, 'recipes');
    await fs.writeFile(path.join(dir, 'page.json'), '{"name":"Recipe box",,"icon":"list"}');
    const listed = await store.list();
    expect(listed).toMatchObject([{ id: 'personal:recipes', name: 'Recipe box', broken: true }]);
    expect(listed[0].connections).toBeUndefined();
    expect(store.lastListPossiblyIncomplete).toBe(true);
    expect(await store.get('personal:recipes')).toMatchObject({ ok: false, failure: { kind: 'broken' } });
  });

  it('counts the connection lines it could not read', async () => {
    const dir = await writePage(personal, 'typo');
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Typo', connections: [{ id: 'a', kind: 'new-session' }] }));
    expect((await store.list())[0]).toMatchObject({ unreadLines: 1 });
  });

  it('does not call lines unreadable when they were read and refused together', async () => {
    const dir = await writePage(personal, 'combo');
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Combo', connections: [{ id: 'g', kind: 'open' }, { id: 'y', kind: 'youcoded' }] }));
    const page = (await store.list())[0];
    expect(page.connections).toBeUndefined();
    expect(page.unreadLines).toBeUndefined();
  });
});

describe('helpers', () => {
  it('slugFromId and isUnderPagesDir', () => {
    expect(slugFromId('project:my-app:week-planner')).toBe('week-planner');
    expect(isUnderPagesDir('/p', '/p/Pages/x/page.html')).toBe(true);
    expect(isUnderPagesDir('/p', 'Pages/x/data.json')).toBe(true);
    expect(isUnderPagesDir('/p', '/p/src/Pages.tsx')).toBe(false);
  });
});

describe('the built-in Office page', () => {
  const withOffice = (listed: boolean) => new PagesStore({
    personalRoot: () => personal,
    listProjects: async () => [{ name: 'demo', path: project }],
    deviceId: () => 'dev-1',
    localFallbackDir: () => path.join(root, 'local'),
    officeListed: async () => listed,
  });

  it('is listed, unpinned, where the Office add-on is installed', async () => {
    const pages = await withOffice(true).list();
    expect(pages.find((p) => p.id === OFFICE_PAGE_ID)).toMatchObject({ name: 'Office', home: { kind: 'builtin' }, pinned: false });
  });

  it('is not listed where the add-on is missing', async () => {
    expect((await withOffice(false).list()).map((p) => p.id)).not.toContain(OFFICE_PAGE_ID);
    expect((await store.list()).map((p) => p.id)).not.toContain(OFFICE_PAGE_ID);
  });

  it('pins and unpins like any page, though it has no folder', async () => {
    const s = withOffice(true);
    expect((await s.setPinned(OFFICE_PAGE_ID, true)).find((p) => p.id === OFFICE_PAGE_ID)!.pinned).toBe(true);
    expect((await s.list()).find((p) => p.id === OFFICE_PAGE_ID)!.pinned).toBe(true);
    expect((await s.setPinned(OFFICE_PAGE_ID, false)).find((p) => p.id === OFFICE_PAGE_ID)!.pinned).toBe(false);
  });

  it('cannot be pinned where the add-on is missing', async () => {
    await withOffice(false).setPinned(OFFICE_PAGE_ID, true);
    expect((await withOffice(true).list()).find((p) => p.id === OFFICE_PAGE_ID)!.pinned).toBe(false);
  });
});

// The Automations screen is only reachable through this list: the app's own page, on every computer, with no folder.
describe('the built-in Automations page', () => {
  it('is listed and pins like any page', async () => {
    // As the app wires it (ipc-handlers.ts): the store is given the automations to tell about a deleted page.
    const store = new PagesStore({
      personalRoot: () => personal,
      listProjects: async () => [],
      deviceId: () => 'dev-1',
      localFallbackDir: () => path.join(root, 'local'),
      automationsListed: true,
    });
    expect((await store.list()).find((p) => p.id === AUTOMATIONS_PAGE_ID)).toMatchObject({ name: 'Automations', home: { kind: 'builtin' }, pinned: false });
    expect((await store.setPinned(AUTOMATIONS_PAGE_ID, true)).find((p) => p.id === AUTOMATIONS_PAGE_ID)!.pinned).toBe(true);
    expect((await store.list()).find((p) => p.id === AUTOMATIONS_PAGE_ID)!.pinned).toBe(true);
    expect((await store.setPinned(AUTOMATIONS_PAGE_ID, false)).find((p) => p.id === AUTOMATIONS_PAGE_ID)!.pinned).toBe(false);
  });
});

describe('the built-in Inbox', () => {
  const inbox = (personalRoot: () => string | null = () => personal) => new PagesStore({
    personalRoot, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'local'), inboxListed: true,
  });
  const listed = async (s: PagesStore) => (await s.list()).find((p) => p.id === INBOX_PAGE_ID);
  const make = async (n: number) => {
    for (let i = 0; i < n; i++) await writePage(personal, `p${i}`);
  };

  it('is not listed unless the app says it has an Inbox', async () => {
    expect(await listed(store)).toBeUndefined();
  });

  it('is pinned on first run, and takes one of the four places', async () => {
    const s = inbox();
    expect((await listed(s))!.pinned).toBe(true);
    await make(MAX_PINNED_PAGES);
    await s.list();
    for (let i = 0; i < MAX_PINNED_PAGES; i++) await s.setPinned(`personal:p${i}`, true);
    expect((await s.list()).filter((p) => p.pinned)).toHaveLength(MAX_PINNED_PAGES);
    expect((await s.list()).find((p) => p.id === `personal:p${MAX_PINNED_PAGES - 1}`)!.pinned).toBe(false);
  });

  it('is left unpinned when four are already pinned, and does not jump in when one is freed', async () => {
    await make(MAX_PINNED_PAGES);
    await store.list();
    for (let i = 0; i < MAX_PINNED_PAGES; i++) await store.setPinned(`personal:p${i}`, true);
    const s = inbox();
    expect((await listed(s))!.pinned).toBe(false);
    await s.setPinned('personal:p0', false);
    expect((await listed(inbox()))!.pinned).toBe(false);
  });

  it('stays unpinned after a restart once the person unpinned it', async () => {
    const s = inbox();
    await s.list();
    await s.setPinned(INBOX_PAGE_ID, false);
    expect((await listed(s))!.pinned).toBe(false);
    expect((await listed(inbox()))!.pinned).toBe(false);
  });

  it('can be pinned again', async () => {
    const s = inbox();
    await s.list();
    await s.setPinned(INBOX_PAGE_ID, false);
    await s.setPinned(INBOX_PAGE_ID, true);
    expect((await listed(s))!.pinned).toBe(true);
  });

  it('is offered again to a pins file that did not exist before (the Personal folder appearing after first run)', async () => {
    let ready = false;
    const s = inbox(() => (ready ? personal : null));
    expect((await listed(s))!.pinned).toBe(true);
    ready = true;
    expect((await listed(s))!.pinned).toBe(true);
  });

  it('stays unpinned when the Personal folder appears after the person unpinned it', async () => {
    let ready = false;
    const s = inbox(() => (ready ? personal : null));
    await s.list();
    await s.setPinned(INBOX_PAGE_ID, false);
    ready = true;
    expect((await listed(s))!.pinned).toBe(false);
    expect((await listed(inbox()))!.pinned).toBe(false);
  });

  it('asked for by several screens at once, is pinned once', async () => {
    const s = inbox();
    const lists = await Promise.all([s.list(), s.list(), s.list()]);
    for (const l of lists) expect(l.find((p) => p.id === INBOX_PAGE_ID)!.pinned).toBe(true);
  });

  // A dev copy reads and writes the installed app's pins file; its automatic pin must never reach it.
  describe('in a copy that shares the installed app\'s pins file', () => {
    const dev = () => new PagesStore({
      personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'dev-1', localFallbackDir: () => path.join(root, 'devdata'),
      inboxListed: true, inboxPinUnsaved: true,
    });
    const pinFile = () => path.join(personal, 'Pages', '.pins', 'dev-1.json');
    const filed = async () => JSON.parse(await fs.readFile(pinFile(), 'utf8')).pinned as string[];

    it('shows the Inbox pinned and writes no pins file', async () => {
      expect((await listed(dev()))!.pinned).toBe(true);
      await expect(fs.stat(pinFile())).rejects.toBeTruthy();
    });

    it('leaves an existing pins file byte for byte, through unpinning and pinning the Inbox', async () => {
      await make(1);
      await store.setPinned('personal:p0', true);
      const before = await fs.readFile(pinFile(), 'utf8');
      const s = dev();
      expect((await listed(s))!.pinned).toBe(true);
      await s.setPinned(INBOX_PAGE_ID, false);
      expect((await listed(s))!.pinned).toBe(false);
      await s.setPinned(INBOX_PAGE_ID, true);
      expect((await listed(s))!.pinned).toBe(true);
      expect(await fs.readFile(pinFile(), 'utf8')).toBe(before);
    });

    it('never adds the Inbox to the file when another page is pinned, and counts it as a place', async () => {
      await make(MAX_PINNED_PAGES);
      const s = dev();
      for (let i = 0; i < MAX_PINNED_PAGES; i++) await s.setPinned(`personal:p${i}`, true);
      expect(await filed()).not.toContain(INBOX_PAGE_ID);
      expect((await s.list()).filter((p) => p.pinned)).toHaveLength(MAX_PINNED_PAGES);
    });

    it('leaves the Inbox unpinned when the installed app already has four pins', async () => {
      await make(MAX_PINNED_PAGES);
      await store.list();
      for (let i = 0; i < MAX_PINNED_PAGES; i++) await store.setPinned(`personal:p${i}`, true);
      expect((await listed(dev()))!.pinned).toBe(false);
    });
  });
});
