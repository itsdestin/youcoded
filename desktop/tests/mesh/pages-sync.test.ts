// The personal Pages folder between two REAL mesh services (in-memory relay, virtual clock, real git underneath), read through the real PagesStore:
// pages that already exist on both devices join without losing any, edits / deletes / data saves travel, two offline edits end the same on both devices with
// the pages store's own "(from device, date)" convention, pins stay on their device, and the folder never shows up as a project.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
import { PagesStore } from '../../src/main/pages/pages-store';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

interface Side { personal: string; pages: string; store: PagesStore }
function side(name: string): Side {
  const personal = path.join(tmp(`pages-${name}-`), 'Personal'); const pages = path.join(personal, 'Pages');
  fs.mkdirSync(pages, { recursive: true });
  const store = new PagesStore({ personalRoot: () => personal, listProjects: async () => [], deviceId: () => `dev-${name}`, localFallbackDir: () => path.join(personal, '..', 'local') });
  return { personal, pages, store };
}
const writePage = (s: Side, slug: string, html: string, name = slug): void => {
  const dir = path.join(s.pages, slug); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'page.json'), JSON.stringify({ name, description: '', icon: 'page', updatedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, 'page.html'), html);
};
const slugs = async (s: Side): Promise<string[]> => (await s.store.list()).map((p) => p.id.replace('personal:', '')).sort();
const visible = (dir: string): string[] => fs.readdirSync(dir).filter((f) => !f.startsWith('.')).sort();

/** Two paired devices; each starts carrying its own Pages folder (what the app does at every start). Pages that already exist are set up BEFORE this, like a device that is switching over. */
async function two(prepare?: (a: Side, b: Side) => void) {
  W = serviceWorld(['A', 'B'], { files: true });
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const a = side('A'); const b = side('B'); prepare?.(a, b);
  expect(await A.svc.syncPersonalPages(a.pages)).toBe(true); expect(await B.svc.syncPersonalPages(b.pages)).toBe(true);
  const pa = await A.svc.registerProject({ id: 'project:personal-pages', kind: 'project', root: a.pages }, 'personal-pages');
  const pb = await B.svc.registerProject({ id: 'project:personal-pages', kind: 'project', root: b.pages }, 'personal-pages');
  const round = async (): Promise<void> => { await pa.pump(); await pb.pump(); };
  const settle = async (n = 6): Promise<void> => { for (let i = 0; i < n; i++) { await round(); await W.elapse(1_000, 500); } };
  return { A, B, a, b, pa, pb, round, settle };
}

describe('the personal Pages folder over the real services', () => {
  it('pages that already exist on each device join without losing any, and a page both made is kept as two', async () => {
    const { a, b, settle } = await two((x, y) => { writePage(x, 'only-on-a', '<p>A</p>'); writePage(y, 'only-on-b', '<p>B</p>'); writePage(x, 'both', '<p>from A</p>'); writePage(y, 'both', '<p>from B</p>'); });
    await W.until(async () => { await settle(1); return (await slugs(a)).includes('only-on-b') && (await slugs(b)).includes('only-on-a'); }, 'each device gets the other\'s page', 120_000, 500);
    await settle();
    expect(await slugs(a)).toEqual(expect.arrayContaining(['only-on-a', 'only-on-b', 'both']));
    // the clash on page.html of "both": one name keeps one version, the other is kept as a "(from device, date)" copy (the same on both devices)
    const htmls = (s: Side): string[] => fs.readdirSync(path.join(s.pages, 'both')).filter((f) => f.endsWith('.html')).sort();
    expect(htmls(a)).toEqual(htmls(b));
    expect(htmls(a).length).toBe(2);
    expect(htmls(a).filter((f) => / \(from [^,()]+, [^()]+\)\.html$/.test(f)).length).toBe(1);   // exactly ONE copy, not two
  }, 400_000);

  it('a page made on one device appears on the other; its saved data and a delete follow, and the page store reads the new data', async () => {
    const { a, b, settle } = await two();
    writePage(a, 'garden', '<p>plan</p>', 'Garden');
    await W.until(async () => { await settle(1); return (await slugs(b)).includes('garden'); }, 'the page reaches B', 120_000, 500);
    expect((await b.store.list()).find((p) => p.id === 'personal:garden')?.name).toBe('Garden');
    // the page's data file changes while B could have it open: the next read shows it
    expect(await a.store.setData('personal:garden', { beds: 3 })).toEqual({ ok: true });
    await W.until(async () => { await settle(1); const g = await b.store.get('personal:garden'); return g.ok && JSON.stringify(g.page.data) === '{"beds":3}'; }, 'the data reaches B', 120_000, 500);
    fs.rmSync(path.join(a.pages, 'garden'), { recursive: true });
    await W.until(async () => { await settle(1); return !(await slugs(b)).includes('garden'); }, 'the delete reaches B', 120_000, 500);
  }, 400_000);

  it('edits made on both devices while neither could see the other end the same everywhere, with one copy per clash', async () => {
    const { a, b, settle } = await two();
    writePage(a, 'todo', 'line 1\nline 2\nline 3\n', 'Todo');
    await W.until(async () => { await settle(1); return (await slugs(b)).includes('todo'); }, 'the page reaches B', 120_000, 500);
    await settle(2);
    // both change the same line of page.html and both save data (no round between: each is "offline" to the other)
    fs.writeFileSync(path.join(a.pages, 'todo', 'page.html'), 'line 1\nA edit\nline 3\n');
    fs.writeFileSync(path.join(b.pages, 'todo', 'page.html'), 'line 1\nB edit\nline 3\n');
    await a.store.setData('personal:todo', { by: 'A' });
    const t = Date.now(); while (Date.now() === t) { /* a later stamp for B's save: the pages store keeps the newer data */ }
    await b.store.setData('personal:todo', { by: 'B' });
    await W.until(async () => { await settle(1); return visible(path.join(a.pages, 'todo')).length === visible(path.join(b.pages, 'todo')).length && visible(path.join(a.pages, 'todo')).length >= 4; }, 'both devices hold the clash copies', 180_000, 500);
    const copies = (s: Side): string[] => visible(path.join(s.pages, 'todo')).filter((f) => f.includes(' (from '));
    expect(copies(a)).toEqual(copies(b));
    expect(copies(a).length).toBe(2);                                  // one for page.html and one for data.json, never two for the same file
    // the pages store folds what it knows how to (the newer data), then everything settles to the same files
    const ga = await a.store.get('personal:todo'); const gb = await b.store.get('personal:todo');
    expect(ga.ok && gb.ok && JSON.stringify(ga.page.data) === '{"by":"B"}' && JSON.stringify(gb.page.data) === '{"by":"B"}').toBe(true);
    await settle(8);
    expect(fs.readFileSync(path.join(a.pages, 'todo', 'page.html'), 'utf8')).toBe(fs.readFileSync(path.join(b.pages, 'todo', 'page.html'), 'utf8'));
    expect(visible(path.join(a.pages, 'todo'))).toEqual(visible(path.join(b.pages, 'todo')));
  }, 500_000);

  it('pins stay on the device that made them', async () => {
    const { a, b, settle } = await two();
    writePage(a, 'pinme', '<p>x</p>');
    await W.until(async () => { await settle(1); return (await slugs(b)).includes('pinme'); }, 'the page reaches B', 120_000, 500);
    const listed = await a.store.setPinned('personal:pinme', true);
    expect(listed.find((p) => p.id === 'personal:pinme')?.pinned).toBe(true);
    await settle(6);
    expect(fs.existsSync(path.join(a.pages, '.pins'))).toBe(true);
    expect(fs.existsSync(path.join(b.pages, '.pins'))).toBe(false);
    expect((await b.store.list()).find((p) => p.id === 'personal:pinme')?.pinned).toBe(false);
  }, 400_000);

  it('the folder is never listed as a project (problems, chats by project, restore deleted files), and another device cannot ask to copy it', async () => {
    const { A, B, a, b, settle } = await two();
    writePage(a, 'gone-soon', '<p>x</p>');
    await W.until(async () => { await settle(1); return (await slugs(b)).includes('gone-soon'); }, 'the page reaches B', 120_000, 500);
    fs.rmSync(path.join(b.pages, 'gone-soon'), { recursive: true });
    await settle(4);
    for (const d of [A, B]) {
      expect((await d.svc.projectAttention()).map((p) => p.id)).not.toContain('personal-pages');
      expect((await d.svc.projectChats()).map((p) => p.id)).not.toContain('personal-pages');
      expect((await d.svc.heldFiles()).map((p) => p.project)).not.toContain('personal-pages');
    }
  }, 400_000);
});

describe('pages that live inside a project', () => {
  it('already ride their project: a page in a shared project\'s Pages folder reaches the other device with no Pages-specific setup', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const ra = path.join(tmp('proj-A-'), 'work'); const rb = path.join(tmp('proj-B-'), 'work'); fs.mkdirSync(ra, { recursive: true }); fs.mkdirSync(rb, { recursive: true });
    const pa = await A.svc.registerProject({ id: 'project:p1', kind: 'project', root: ra }, 'p1'); const pb = await B.svc.registerProject({ id: 'project:p1', kind: 'project', root: rb }, 'p1');
    const dir = path.join(ra, 'Pages', 'in-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'page.json'), JSON.stringify({ name: 'In project', icon: 'page', updatedAt: new Date().toISOString() })); fs.writeFileSync(path.join(dir, 'page.html'), '<p>x</p>');
    await W.until(async () => { await pa.pump(); await pb.pump(); return fs.existsSync(path.join(rb, 'Pages', 'in-project', 'page.html')); }, 'the page reaches B with its project', 120_000, 500);
    const store = new PagesStore({ personalRoot: () => null, listProjects: async () => [{ name: 'p1', path: rb }], deviceId: () => 'dev-B', localFallbackDir: () => rb });
    expect((await store.list()).map((p) => p.id)).toContain('project:p1:in-project');
  }, 300_000);
});
