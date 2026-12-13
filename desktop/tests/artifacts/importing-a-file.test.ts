// Adding a file to a project folder (the Files tab's "Add file" / Move / Copy): what lands where, what is never
// overwritten or deleted without the person having been shown it, and what a failed copy leaves behind.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { importFile } from '../../src/main/artifacts/import-file';

let tmp: string, root: string, outside: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'import-file-'));
  root = path.join(tmp, 'proj');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(tmp, { recursive: true, force: true }); });

const src = (name: string, body = 'hello') => { const p = path.join(outside, name); fs.writeFileSync(p, body); return p; };
const put = (rel: string, body: string) => fs.writeFileSync(path.join(root, rel), body);
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const strays = () => fs.readdirSync(root).filter((f) => f.endsWith('.part'));
/** One import call with the common defaults (copy into the project root, skip on a clash). */
const imp = (sourcePath: string, over: Partial<Parameters<typeof importFile>[0]> = {}) =>
  importFile({ projectRoot: root, sourcePath, destDir: root, mode: 'copy', onCollision: 'skip', ...over });

describe('bringing a file into the project', () => {
  it('copy keeps the original, move removes it, and either can target a sub-folder', async () => {
    const a = src('budget.xlsx');
    expect(await imp(a, { destDir: path.join(root, 'docs') })).toMatchObject({ ok: true, skipped: false });
    expect(read('docs/budget.xlsx')).toBe('hello');
    expect(fs.existsSync(a)).toBe(true);
    const b = src('notes.md');
    expect(await imp(b, { mode: 'move' })).toMatchObject({ ok: true, skipped: false });
    expect(read('notes.md')).toBe('hello');
    expect(fs.existsSync(b)).toBe(false);
  });

  it('a name clash follows the chosen rule: skip changes nothing (even a move keeps its source), replace overwrites, keep-both counts up', async () => {
    put('notes.md', 'ORIGINAL');
    const s = src('notes.md', 'NEW');
    expect(await imp(s)).toEqual({ ok: true, skipped: true });
    // WHY: a skipped move must be a no-op, never a silent delete of the person's file.
    expect(await imp(s, { mode: 'move' })).toEqual({ ok: true, skipped: true });
    expect(fs.existsSync(s)).toBe(true);
    expect(read('notes.md')).toBe('ORIGINAL');

    expect(await imp(s, { onCollision: 'keep-both' })).toMatchObject({ ok: true, relPath: 'notes (2).md' });
    expect(await imp(s, { onCollision: 'keep-both' })).toMatchObject({ ok: true, relPath: 'notes (3).md' });
    expect(read('notes.md')).toBe('ORIGINAL');
    expect(read('notes (2).md')).toBe('NEW');

    expect(await imp(s, { onCollision: 'replace' })).toMatchObject({ ok: true, relPath: 'notes.md' });
    expect(read('notes.md')).toBe('NEW');
  });

  // WHY: the temporary copy used to embed the full name and overflowed the 255-byte file-name limit.
  it('a file whose name is near the file-name limit still imports', async () => {
    const name = 'a'.repeat(230) + '.pdf';
    expect(await imp(src(name))).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(root, name))).toBe(true);
  });
});

describe('what an import refuses', () => {
  it('a folder outside the project is refused, and a same-named file there is never revealed as "skipped"', async () => {
    const s = src('evil.md');
    expect(await imp(s, { destDir: path.join(root, '..', 'outside'), onCollision: 'replace' })).toMatchObject({ ok: false });
    // WHY: the clash probe once ran before the folder check, turning "skip" into a does-this-exist oracle for any path.
    const other = path.join(tmp, 'outside-dest');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'evil.md'), 'PRE-EXISTING OUTSIDE');
    const r = await imp(s, { destDir: other });
    expect(r.ok).toBe(false);
    expect((r as any).skipped).not.toBe(true);
    expect(fs.readFileSync(path.join(other, 'evil.md'), 'utf8')).toBe('PRE-EXISTING OUTSIDE');
  });

  it('writing into .claude/ or over a .env needs a deliberate confirm the Move/Copy dialog does not give; a missing source reports the real code', async () => {
    fs.mkdirSync(path.join(root, '.claude'));
    const cfg = src('settings.json', '{}');
    expect(await imp(cfg, { destDir: path.join(root, '.claude'), onCollision: 'replace' })).toMatchObject({ ok: false, error: 'needs-confirm' });
    expect(fs.existsSync(path.join(root, '.claude', 'settings.json'))).toBe(false);
    put('.env', 'SECRET=1');
    expect(await imp(src('.env', 'SECRET=2'), { onCollision: 'replace' })).toMatchObject({ ok: false, error: 'needs-confirm' });
    expect(read('.env')).toBe('SECRET=1');
    expect(await imp(path.join(outside, 'ghost.md'), { onCollision: 'replace' })).toMatchObject({ ok: false, error: 'ENOENT' });
  });

  it.each([
    ['move + replace', { mode: 'move', onCollision: 'replace' }],
    ['move + keep both', { mode: 'move', onCollision: 'keep-both' }],
    ['copy + replace', { mode: 'copy', onCollision: 'replace' }],
  ] as const)('importing a file onto itself leaves it alone (%s)', async (_n, opts) => {
    // WHY: a same-inode copy "succeeds" while the move then unlinked the only copy.
    const self = path.join(root, 'docs', 'notes.md');
    fs.writeFileSync(self, 'MINE');
    const r = await imp(self, { destDir: path.join(root, 'docs'), ...opts });
    expect(r).toMatchObject({ ok: true, skipped: true, reason: 'already-in-place' });
    expect((r as any).relPath.replace(/\\/g, '/')).toBe('docs/notes.md');
    expect(fs.readdirSync(path.join(root, 'docs'))).toEqual(['notes.md']);
    expect(fs.readFileSync(self, 'utf8')).toBe('MINE');
  });

  it('a source reached through a symlinked folder is still recognised as the same file', async () => {
    try { fs.symlinkSync(path.join(root, 'docs'), path.join(root, 'linked'), 'dir'); } catch { return; }   // Windows without developer mode
    const self = path.join(root, 'docs', 'notes.md');
    fs.writeFileSync(self, 'MINE');
    const r = await imp(path.join(root, 'linked', 'notes.md'), { destDir: path.join(root, 'docs'), mode: 'move', onCollision: 'replace' });
    expect(r).toMatchObject({ ok: true, skipped: true, reason: 'already-in-place' });
    expect(fs.existsSync(self)).toBe(true);
  });

  it('replace only overwrites a clash the dialog actually listed; anything else is kept alongside, even for a move', async () => {
    put('package-lock.json', 'ORIGINAL');
    const s = src('package-lock.json', 'NEW');
    expect(await imp(s, { onCollision: 'replace', disclosedCollisions: ['notes.md'] })).toMatchObject({ ok: true, relPath: 'package-lock (2).json' });
    expect(read('package-lock.json')).toBe('ORIGINAL');
    fs.rmSync(path.join(root, 'package-lock (2).json'));
    await imp(s, { mode: 'move', onCollision: 'replace', disclosedCollisions: [] });
    expect(read('package-lock.json')).toBe('ORIGINAL');
    expect(read('package-lock (2).json')).toBe('NEW');

    put('notes.md', 'ORIGINAL');
    expect(await imp(src('notes.md', 'NEW'), { onCollision: 'replace', disclosedCollisions: ['notes.md'] })).toMatchObject({ ok: true, relPath: 'notes.md' });
    expect(read('notes.md')).toBe('NEW');
  });
});

describe('a copy that fails part-way', () => {
  // A mid-write failure leaves a PARTIAL file (copyFile truncates then streams), so a plain rejection would not reproduce it.
  const copyFileWrites = (body: string, code?: string) =>
    vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (_s: any, dest: any) => {
      fs.writeFileSync(dest as string, body);
      if (code) throw Object.assign(new Error(`simulated ${code}`), { code });
    });

  it.each([
    ['a write error over an existing file', 'copy', 'replace', 'ENOSPC', 'PART', true],
    ['a write error for a new file', 'move', 'skip', 'EIO', 'PART', false],
    ['a short write that did not throw', 'move', 'replace', 'COPY_INCOMPLETE', 'SHORT', true],
  ] as const)('%s: the destination and the source are as they were, with no temp debris', async (_n, mode, onCollision, error, partial, existed) => {
    if (existed) put('notes.md', 'ORIGINAL');
    const s = src('notes.md', 'A MUCH LONGER BODY');
    copyFileWrites(partial, error === 'COPY_INCOMPLETE' ? undefined : error);
    const r = await imp(s, { mode, onCollision, disclosedCollisions: ['notes.md'] });
    expect(r).toMatchObject({ ok: false, error });
    expect(fs.existsSync(path.join(root, 'notes.md')) ? read('notes.md') : null).toBe(existed ? 'ORIGINAL' : null);
    expect(fs.existsSync(s)).toBe(true);
    expect(strays()).toEqual([]);
  });
});
