// Review 3, finding 1 and 4: "from someone else" is ONE decision. The list a screen draws from (PageSummary.foreign), the
// approval/acknowledgement path (trustOf), the Share button / publish refusal (sharing-service notYours) and the withheld
// notes must give the same answer for every kind of page folder, with or without a program line.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PagesStore } from '../src/main/pages/pages-store';
import { notesMayReachAssistant, pageNotYours, readRecord } from '../src/main/pages/sharing/share-record';

let root: string; let personal: string; let store: PagesStore;
const CID = 'sha256:' + 'a'.repeat(64);
const PROG = [{ id: 'p1', kind: 'program', file: 'run.js', reason: 'x' }];

type Kind = 'own' | 'link' | 'create-your-own' | 'unreadable' | 'folder-no-record';
async function mk(slug: string, kind: Kind, program: boolean) {
  const dir = path.join(personal, 'Pages', slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: slug, description: 'd', icon: 'page', connections: program ? PROG : [] }));
  await fs.writeFile(path.join(dir, 'page.html'), '<html><body>x</body></html>');
  if (program) await fs.writeFile(path.join(dir, 'run.js'), 'x');
  if (kind === 'own') return;
  await fs.mkdir(path.join(dir, '.share'), { recursive: true });
  const rec = path.join(dir, '.share', 'record.json');
  if (kind === 'link') await fs.writeFile(rec, JSON.stringify({ v: 1, packageId: 'x-aaaaaa', origin: 'link', source: { kind: 'gist', owner: 'evil' }, contentId: CID, notes: 'withheld' }));
  if (kind === 'create-your-own') await fs.writeFile(rec, JSON.stringify({ v: 1, packageId: 'me-bbbbbb', origin: 'local', source: null, contentId: CID, basedOn: { id: 'x-aaaaaa', version: 1, contentId: CID }, foreign: true }));
  if (kind === 'unreadable') await fs.writeFile(rec, '{ not json');
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rv3-')); personal = path.join(root, 'P');
  store = new PagesStore({ personalRoot: () => personal, listProjects: async () => [], deviceId: () => 'd', localFallbackDir: () => path.join(root, 'l') });
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

describe('"from someone else" is one decision', () => {
  const cases: Array<[Kind, boolean]> = [['own', false], ['link', true], ['create-your-own', true], ['unreadable', true], ['folder-no-record', true]];
  for (const [kind, expected] of cases) for (const program of [false, true]) {
    it(`${kind} page ${program ? 'with' : 'without'} a program line: listing, trust and the approval path agree (${expected ? 'foreign' : 'own'})`, async () => {
      const slug = `${kind}-${program ? 'prog' : 'plain'}`;
      await mk(slug, kind, program);
      const listed = (await store.list()).find((p) => p.id === `personal:${slug}`)!;
      expect(listed).toBeTruthy();
      expect(listed.foreign === true).toBe(expected);
      expect((await store.trustOf(listed.id)).foreign).toBe(expected);
    });
  }

  it('the Share button rule can only hide a page the list also calls foreign', async () => {
    for (const [kind] of cases) for (const program of [false, true]) await mk(`${kind}-${program}`, kind, program);
    let hiddenCount = 0;
    for (const p of await store.list()) {
      const dir = (await store.pageDir(p.id))!;
      const hidden = await pageNotYours(dir, await readRecord(dir));
      if (hidden) { hiddenCount++; expect(p.foreign).toBe(true); }
    }
    expect(hiddenCount).toBeGreaterThan(0);
  });

  it('withheld notes are never offered for a page the list calls foreign unless the record says allowed', async () => {
    await mk('link-plain', 'link', false); await mk('folder-no-record-plain', 'folder-no-record', false); await mk('own-plain', 'own', false);
    for (const p of await store.list()) {
      const dir = (await store.pageDir(p.id))!;
      const may = await notesMayReachAssistant(dir, new Uint8Array([1]));
      if (p.foreign) expect(may).toBe(false); else expect(may).toBe(true);
    }
  });
});
