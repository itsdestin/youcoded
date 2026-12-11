// pages sharing task 11: finding out whether a page you added has a newer version. Fake clock, fake sources:
// no network, no GitHub. The promises tested: only catalog and link pages are asked; one cheap question per
// page (a "not modified" answer costs nothing); the first rate-limit answer stops the whole run for the day;
// a version you said "keep mine" to stays quiet; "later" lasts until the app restarts; a file copy is never checked.
import { describe, it, expect } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPackage } from '../src/main/pages/sharing/package-format';
import { UpdateChecker, isCopyChanged, dismissVersion, type UpdateSubject, type UpdateDeps, type GistCheck } from '../src/main/pages/sharing/page-updates';
import { readRecord, writeRecord, type ShareRecord } from '../src/main/pages/sharing/share-record';

const mkPkg = (html: string, md?: string) => buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 1, pageHtml: html, pageMd: md, pageJson: { name: 'Money', connections: [] } });
const OLD = mkPkg('<h1>old</h1>', 'notes');
const NEW = mkPkg('<h1>new</h1>', 'notes');

const subject = (id: string, source: ShareRecord['source'], extra: Partial<ShareRecord> = {}): UpdateSubject => ({
  pageId: id, pageDir: '/unused/' + id,
  record: { v: 1, packageId: 'money-3f9a2c', origin: source?.kind === 'gist' ? 'link' : 'catalog', source, contentId: OLD.contentId, ...extra } as ShareRecord,
});

function harness(subjects: UpdateSubject[], over: Partial<UpdateDeps> = {}) {
  const log: string[] = []; let now = 1_000_000; const slept: number[] = [];
  const deps: UpdateDeps = {
    subjects: async () => subjects,
    catalogContentId: async (id) => { log.push('catalog:' + id); return NEW.contentId; },
    checkGist: async (id, etag) => { log.push(`gist:${id}:${etag ?? '-'}`); return { status: 'ok', etag: 'e1', bytes: NEW.bytes } as GistCheck; },
    pluginContentId: async (pluginId, part) => { log.push(`plugin:${pluginId}:${part}`); return NEW.contentId; },
    changed: async () => false,
    now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; },
    appVersion: '1.3.0', staggerMs: 4000, ...over,
  };
  return { checker: new UpdateChecker(deps), log, slept, advance: (ms: number) => { now += ms; } };
}
const G = 'a'.repeat(32);

describe('update check: which pages are asked', () => {
  it('asks the catalog for catalog pages and the gist for link pages', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'money-3f9a2c' }), subject('p2', { kind: 'gist', id: G, owner: 'sam' })]);
    const out = await h.checker.run();
    expect(h.log).toEqual(['catalog:money-3f9a2c', `gist:${G}:-`]);
    expect(out.map((e) => [e.pageId, e.state, e.contentId])).toEqual([['p1', 'available', NEW.contentId], ['p2', 'available', NEW.contentId]]);
  });

  it('never checks a copy that came from a file', async () => {
    const h = harness([subject('f', { kind: 'file' }), subject('n', null)]);
    expect(await h.checker.run()).toEqual([]);
    expect(h.log).toEqual([]);
  });

  it('does not poll a page that came with a plugin, but rescans it when that plugin updates', async () => {
    const h = harness([subject('pl', { kind: 'plugin', pluginId: 'budget', part: 'money' }), subject('other', { kind: 'plugin', pluginId: 'zzz', part: 'x' })]);
    expect(await h.checker.run()).toEqual([]);
    expect(h.log).toEqual([]);
    const out = await h.checker.rescanPlugin('budget');
    expect(h.log).toEqual(['plugin:budget:money']);
    expect(out).toEqual([expect.objectContaining({ pageId: 'pl', state: 'available', contentId: NEW.contentId })]);
  });
});

describe('update check: sources that cannot answer', () => {
  it('catalog pages are skipped, not reported as gone, while there is no catalog to ask', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' })], { catalogContentId: undefined });
    expect(await h.checker.run()).toEqual([]);
  });
  it('a gist look that fails (offline, mid-update) is skipped and the rest of the run goes on', async () => {
    const h = harness([subject('a', { kind: 'gist', id: G, owner: 's' }), subject('c', { kind: 'catalog', id: 'm' })], { checkGist: async () => { throw new Error('offline'); } });
    expect((await h.checker.run()).map((e) => e.pageId)).toEqual(['c']);
  });
});

describe('update check: answers', () => {
  it('says "none" when the source still has what the page was added with', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' })], { catalogContentId: async () => OLD.contentId });
    expect((await h.checker.run())[0]).toMatchObject({ state: 'none', changed: false });
  });

  it('says "gone" when the listing or the link no longer exists (the page keeps working)', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' }), subject('p2', { kind: 'gist', id: G, owner: 's' })], {
      catalogContentId: async () => null, checkGist: async () => ({ status: 'gone' }),
    });
    expect((await h.checker.run()).map((e) => e.state)).toEqual(['gone', 'gone']);
  });

  it('remembers a gist ETag and a "not modified" answer keeps the earlier result without recomputing', async () => {
    let n = 0;
    const h = harness([subject('p2', { kind: 'gist', id: G, owner: 's' })], {
      checkGist: async (_id, etag) => (++n === 1 ? { status: 'ok', etag: 'W/"abc"', bytes: NEW.bytes } : (etag === 'W/"abc"' ? { status: 'unchanged' } : { status: 'gone' })),
    });
    const first = await h.checker.run();
    h.advance(25 * 3600_000);
    const second = await h.checker.run();
    expect(second).toEqual(first);
    expect(second[0].state).toBe('available');
  });

  it('works out the gist version from the bytes, never from a declared id, and ignores bytes that are not a page', async () => {
    const h = harness([subject('p2', { kind: 'gist', id: G, owner: 's' })], { checkGist: async () => ({ status: 'ok', etag: 'x', bytes: Buffer.from('not a page') }) });
    expect((await h.checker.run())[0]).toMatchObject({ state: 'none', contentId: null });
  });

  it('a version that needs a newer app is not offered', async () => {
    const needsNewer = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 2, minApp: '9.0.0', pageHtml: 'x', pageJson: { name: 'Money', connections: [] } });
    const h = harness([subject('p2', { kind: 'gist', id: G, owner: 's' })], { checkGist: async () => ({ status: 'ok', etag: 'x', bytes: needsNewer.bytes }) });
    expect((await h.checker.run())[0].state).toBe('none');
  });

  it('carries whether the person changed their copy', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' })], { changed: async () => true });
    expect((await h.checker.run())[0]).toMatchObject({ state: 'available', changed: true });
  });
});

describe('update check: pacing and limits', () => {
  it('waits between gist checks and does not wait before the first or after the last', async () => {
    const h = harness([subject('a', { kind: 'gist', id: G, owner: 's' }), subject('b', { kind: 'gist', id: 'b'.repeat(32), owner: 's' }), subject('c', { kind: 'catalog', id: 'm' })]);
    await h.checker.run();
    expect(h.slept).toEqual([4000]);
  });

  it('stops the whole run at the first rate-limit answer and does not ask again until the next day', async () => {
    let asked = 0;
    const h = harness([subject('a', { kind: 'gist', id: G, owner: 's' }), subject('b', { kind: 'gist', id: 'b'.repeat(32), owner: 's' })], {
      checkGist: async () => { asked++; return { status: 'rate' }; },
    });
    await h.checker.run();
    expect(asked).toBe(1);
    h.advance(3600_000);
    await h.checker.run();
    expect(asked).toBe(1);
    h.advance(24 * 3600_000);
    await h.checker.run();
    expect(asked).toBe(2);
  });

  it('runIfDue runs at most once a day', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' })]);
    expect(await h.checker.runIfDue()).not.toBeNull();
    h.advance(3600_000);
    expect(await h.checker.runIfDue()).toBeNull();
    h.advance(24 * 3600_000);
    expect(await h.checker.runIfDue()).not.toBeNull();
  });

  it('tells the windows only when something changed, as a plain list', async () => {
    const seen: any[] = [];
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' })], { onChanged: (l) => seen.push(l) });
    await h.checker.run(); await h.checker.run();
    expect(seen).toEqual([[{ pageId: 'p1', contentId: NEW.contentId, changed: false }]]);
  });
});

describe('update check: dismissed and later', () => {
  it('stays quiet about exactly the version the person kept theirs over', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' }, { dismissed: NEW.contentId })]);
    expect((await h.checker.run())[0].state).toBe('none');
  });

  it('a newer version after "keep mine" is offered again', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' }, { dismissed: 'sha256:older' })]);
    expect((await h.checker.run())[0].state).toBe('available');
  });

  it('"later" is in memory only: the banner is hidden, the dot stays, a new checker shows it again', async () => {
    const h = harness([subject('p1', { kind: 'catalog', id: 'm' })]);
    await h.checker.run();
    h.checker.later('p1');
    expect(h.checker.bannerHidden('p1')).toBe(true);
    expect(h.checker.results().map((e) => e.pageId)).toEqual(['p1']);
    expect(harness([]).checker.bannerHidden('p1')).toBe(false);
  });
});

describe('keep mine is written to the record', () => {
  it('dismissVersion stores exactly that content id and nothing else changes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'upd-'));
    try {
      const rec: ShareRecord = { v: 1, packageId: 'money-3f9a2c', origin: 'catalog', source: { kind: 'catalog', id: 'm' }, contentId: OLD.contentId };
      await writeRecord(dir, rec);
      await dismissVersion(dir, NEW.contentId);
      expect(await readRecord(dir)).toEqual({ ...rec, dismissed: NEW.contentId });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('has the person changed their copy', () => {
  const setup = async (dir: string, pkg = OLD) => {
    for (const f of pkg.files) await fs.writeFile(path.join(dir, f.path), f.bytes);
    await fs.writeFile(path.join(dir, 'data.json'), '{"savedAt":1,"data":{}}');
  };
  const rec = { v: 1, packageId: 'money-3f9a2c', origin: 'catalog', source: null, contentId: OLD.contentId } as ShareRecord;
  const tmp = () => mkdtempSync(path.join(tmpdir(), 'chg-'));

  it('an untouched copy is unchanged, whatever is in data.json', async () => {
    const dir = tmp(); try { await setup(dir); expect(await isCopyChanged({ pageDir: dir, record: rec })).toBe(false); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a page.html edit counts', async () => {
    const dir = tmp(); try { await setup(dir); await fs.writeFile(path.join(dir, 'page.html'), '<h1>mine</h1>'); expect(await isCopyChanged({ pageDir: dir, record: rec })).toBe(true); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a page.md edit does not count when the received notes are known (the assistant keeps notes current)', async () => {
    const dir = tmp(); try {
      await setup(dir); await fs.writeFile(path.join(dir, 'page.md'), 'edited notes');
      expect(await isCopyChanged({ pageDir: dir, record: rec, basePackage: OLD.bytes })).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a page.json change counts, including a new helper in programFiles', async () => {
    const dir = tmp(); try {
      await setup(dir);
      await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Money', connections: [], programFiles: ['h.mjs'] }));
      await fs.writeFile(path.join(dir, 'h.mjs'), 'export {}');
      expect(await isCopyChanged({ pageDir: dir, record: rec, basePackage: OLD.bytes })).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a moved updatedAt alone is not a change', async () => {
    const dir = tmp(); try {
      await setup(dir);
      const j = JSON.parse(await fs.readFile(path.join(dir, 'page.json'), 'utf8')); j.updatedAt = '2030-01-01';
      await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify(j));
      expect(await isCopyChanged({ pageDir: dir, record: rec, basePackage: OLD.bytes })).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('update check: a "not modified" answer is judged against the page as it is now', () => {
  const DAY = 25 * 3600_000;
  const calls = { n: 0 };
  const gist = async (): Promise<GistCheck> => (++calls.n === 1 ? { status: 'ok', etag: 'W/1', bytes: NEW.bytes } : { status: 'unchanged' });
  it('stops showing an update after the person took it, or said keep mine', async () => {
    calls.n = 0;
    const subjects = [subject('p', { kind: 'gist', id: G, owner: 'sam' })];
    const h = harness(subjects, { checkGist: gist });
    await h.checker.run();
    expect(h.checker.results()[0].state).toBe('available');
    subjects[0] = { ...subjects[0], record: { ...subjects[0].record, contentId: NEW.contentId } }; // the person pressed Update
    h.advance(DAY); await h.checker.run();
    expect(h.checker.results()[0].state).toBe('none');
    subjects[0] = { ...subjects[0], record: { ...subjects[0].record, contentId: OLD.contentId, dismissed: NEW.contentId } }; // or Keep mine
    h.advance(DAY); await h.checker.run();
    expect(h.checker.results()[0].state).toBe('none');
  });
  it('forgets a page that was deleted', async () => {
    calls.n = 0;
    const subjects = [subject('p', { kind: 'gist', id: G, owner: 'sam' })];
    const h = harness(subjects, { checkGist: gist });
    await h.checker.run();
    subjects.length = 0;
    h.advance(DAY); await h.checker.run();
    expect(h.checker.results()).toEqual([]);
  });
});

describe('update check: a private-link copy follows the sharer to the public listing', () => {
  const mk = async (owner: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'follow-'));
    const s = subject('p', { kind: 'gist', id: G, owner });
    s.pageDir = dir; await writeRecord(dir, s.record);
    return { dir, s };
  };
  const listing = (over: Record<string, string> = {}) => async () => ({ id: 'money-3f9a2c', owner: 'Sam', contentId: NEW.contentId, ...over });
  it('moves the update source to the listing when its owner is the gist\'s owner and the page id matches', async () => {
    const { dir, s } = await mk('sam');
    try {
      const h = harness([s], { checkGist: async () => ({ status: 'gone' }), lookupListing: listing() });
      await h.checker.run();
      expect(h.checker.results()[0]).toMatchObject({ state: 'available', contentId: NEW.contentId });
      expect((await readRecord(dir))?.source).toEqual({ kind: 'catalog', id: 'money-3f9a2c' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('stays on its gist (gone) when somebody else owns the listing, or the page id differs', async () => {
    for (const over of [{ owner: 'mallory' }, { id: 'other-aaaaaa' }] as Array<Record<string, string>>) {
      const { dir, s } = await mk('sam');
      try {
        const h = harness([s], { checkGist: async () => ({ status: 'gone' }), lookupListing: listing(over) });
        await h.checker.run();
        expect(h.checker.results()[0]).toMatchObject({ state: 'gone' });
        expect((await readRecord(dir))?.source).toMatchObject({ kind: 'gist', owner: 'sam' });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
});
