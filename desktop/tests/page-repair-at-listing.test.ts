// An update cut short is repaired at the first listing, and the repair itself asks the store for the page's
// folder. Through the real service, because the two halves are wired together only there.
import { describe, it, expect, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initPagesService } from '../src/main/pages/pages-service';
import { writeRecord, readRecord, type ShareRecord } from '../src/main/pages/sharing/share-record';

let root: string;
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

/** A promise that fails instead of hanging the run. */
const within = <T>(p: Promise<T>, ms: number): Promise<T> => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('the listing never answered')), ms);
  p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

describe('repairing a cut-short update while listing', () => {
  it('puts the old page back and lists it, rather than waiting on itself', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'page-repair-'));
    const dir = path.join(root, 'Pages', 'money');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>old</h1>');
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Money' }));
    const deps = {
      personalRoot: () => root, listProjects: async () => [], deviceId: () => 'dev-1',
      localFallbackDir: () => path.join(root, 'local'), broadcast: () => {},
    };
    const before = initPagesService(deps);
    const point = await before.versions.checkpoint('personal:money', 'before the update', { full: true, pinned: true });
    if (!point.ok) throw new Error(point.message);
    // The app closed half way through the update: the new page.html landed, the record still says "pending".
    await fs.writeFile(path.join(dir, 'page.html'), '<h1>new</h1>');
    const record: ShareRecord = { v: 1, packageId: 'money-3f9a2c', origin: 'catalog', source: { kind: 'catalog', id: 'money-3f9a2c' }, contentId: `sha256:${'0'.repeat(64)}`, displayVersion: 1 };
    await writeRecord(dir, { ...record, pending: { contentId: `sha256:${'1'.repeat(64)}`, checkpointAt: String(point.at), files: ['page.html', 'page.json'] } });
    expect((await readRecord(dir))?.pending).toBeDefined();

    const after = initPagesService(deps);
    try {
      const pages = await within(after.store.list(), 5000);
      expect(pages.map((p) => p.id)).toEqual(['personal:money']);
      expect(await fs.readFile(path.join(dir, 'page.html'), 'utf8')).toBe('<h1>old</h1>');
      expect((await readRecord(dir))?.pending).toBeUndefined();
    } finally { after.stop(); }
  });
});
