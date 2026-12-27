// A project's comments travel with it (.youcoded/comments/*.json), and nothing else in this app's own folder does; two devices that
// comment at once keep both comments in one file.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SyncSpace } from '../../src/main/sync-spaces/types';
import type { MeshProject } from '../../src/main/mesh/files/project';
import { isCommentsSidecar, neverSyncRule, cannotTravel } from '../../src/main/mesh/files/inbound';
import { serviceWorld, type SDev } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

async function world() {
  W = serviceWorld(['A', 'B'], { files: true });
  const D: Record<string, SDev> = {}; const S: Record<string, SyncSpace> = {}; const P: Record<string, MeshProject> = {};
  for (const n of ['A', 'B']) D[n] = await W.boot(n);
  await D.A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => ['A', 'B'].every((n) => D[n].svc.status().rosterCount >= 3), 'all know all', 120_000);
  for (const n of ['A', 'B']) {
    const root = path.join(tmp(`comments-${n}-`), 'work'); fs.mkdirSync(root, { recursive: true });
    S[n] = { id: 'project:p1', kind: 'project', root }; P[n] = await D[n].svc.registerProject(S[n], 'p1');
  }
  const read = (n: string, f: string): string | null => { const at = path.join(S[n].root, f); return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null; };
  const write = (n: string, f: string, text: string): void => { const at = path.join(S[n].root, f); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text); };
  const rounds = async (): Promise<void> => { for (const n of ['A', 'B']) await P[n].pump(); await W.elapse(1_000, 500); };
  const until = (what: string, when: () => boolean): Promise<unknown> => W.until(async () => { await rounds(); return when(); }, what, 120_000);
  write('A', 'a.txt', 'start\n');
  await until('the start arrives', () => read('B', 'a.txt') === 'start\n');
  return { D, S, P, read, write, rounds, until };
}

const comment = (id: string, text: string, at: number): Record<string, unknown> => ({ id, path: 'a.txt', text, createdAt: at, author: { kind: 'user' }, selector: { type: 'text', quote: 'start' }, replies: [], resolved: false, history: [] });
const sidecar = (...comments: object[]): string => JSON.stringify({ version: 1, comments });
const texts = (raw: string | null): string[] => (raw ? (JSON.parse(raw) as { comments: Array<{ text: string }> }).comments.map((c) => c.text).sort() : []);
const AT = '.youcoded/comments/a.txt.json';

describe('which part of the app folder travels', () => {
  it('only comment files of files that may travel', () => {
    for (const p of [AT, '.youcoded/comments/docs/b.md.json']) { expect(isCommentsSidecar(p)).toBe(true); expect(cannotTravel(p)).toBe(false); expect(neverSyncRule(p)).toBeNull(); }
    for (const p of ['.youcoded/x.json', '.youcoded/comments/.pending/1.json', '.youcoded/comments/a.txt.lock', '.YouCoded/comments/a.json', 'sub/.youcoded/comments/a.json', '.youcoded/comments/../x.json', '.youcoded/comments/.git/a.json', '.youcoded/comments/.youcoded/a.json']) expect(cannotTravel(p)).toBe(true);
    // a comment quotes its file: the comments of a file that never leaves this computer stay too
    expect(neverSyncRule('.youcoded/comments/.env.json')).not.toBeNull();
  });
});

describe('comments reach the other device', () => {
  it('a comment file arrives; nothing else of the app folder does', async () => {
    const t = await world();
    t.write('A', AT, sidecar(comment('c1', 'from the laptop', 1)));
    t.write('A', '.youcoded/comments/.pending/r.json', '{}');
    t.write('A', '.youcoded/other.json', '{}');
    t.write('A', '.gitignore', 'private.txt\n');
    t.write('A', '.youcoded/comments/private.txt.json', sidecar(comment('p1', 'about a file kept out', 1)));
    await t.until('the comment arrives', () => texts(t.read('B', AT)).includes('from the laptop'));
    expect(t.read('B', '.youcoded/comments/.pending/r.json')).toBeNull();
    expect(t.read('B', '.youcoded/other.json')).toBeNull();
    expect(t.read('B', '.youcoded/comments/private.txt.json')).toBeNull();
    // and a change and a removal of it travel as any file's do
    t.write('B', AT, sidecar(comment('c1', 'edited on the desktop', 1)));
    await t.until('the change comes back', () => texts(t.read('A', AT)).includes('edited on the desktop'));
    fs.rmSync(path.join(t.S.A.root, AT));
    await t.until('the removal travels', () => t.read('B', AT) === null);
  }, 400_000);

  it('both devices comment while apart: one file with both, and no second copy', async () => {
    const t = await world();
    t.write('A', AT, sidecar(comment('c1', 'first', 1)));
    await t.until('the first arrives', () => t.read('B', AT) !== null);
    t.D.B.carrier.setOnline(false);
    t.write('A', AT, sidecar(comment('c1', 'first', 1), comment('c2', 'on the laptop', 2)));
    t.write('B', AT, sidecar(comment('c1', 'first', 1), comment('c3', 'on the desktop', 3)));
    await t.rounds();
    t.D.B.carrier.setOnline(true);
    const all = ['first', 'on the desktop', 'on the laptop'];
    await t.until('both have all three', () => ['A', 'B'].every((n) => texts(t.read(n, AT)).join() === all.join()));
    expect(fs.readdirSync(path.join(t.S.A.root, '.youcoded', 'comments'))).toEqual(['a.txt.json']);
  }, 400_000);
});
