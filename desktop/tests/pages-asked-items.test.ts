// Review 3, finding 5 (safe plumbing only): prepare hands the caller the asked items themselves, bounded; a pure replacement works on the
// STAGED copy only; a second identical value elsewhere is replaced too, or reported. Nothing calls the replacement yet.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prepareCopy } from '../src/main/pages/sharing/prepare-copy';
import { findAskedMatches, ASKED_EXCERPT_MAX } from '../src/main/pages/sharing/content-scan';
import { askedItemViews, replaceAskedItemInStaging, MAX_ASKED_ITEMS } from '../src/main/pages/sharing/asked-items';

let root: string; let dir: string;
const sharer = { homeDir: '/home/destin', osUser: 'destin', githubLogin: 'itsdestin' };
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'asked-')); dir = path.join(root, 'page'); await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Bills', description: 'Call me at 555-123-4567', icon: 'page', connections: [] }));
  await fs.writeFile(path.join(dir, 'page.html'), '<html><body>Mail dana.smith@example.com\nagain: dana.smith@example.com</body></html>');
  await fs.writeFile(path.join(dir, 'page.md'), 'notes: write to dana.smith@example.com');
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

describe('prepare returns the asked items', () => {
  it('names kind, file, line and a short excerpt for each, not only a count', async () => {
    const r = await prepareCopy({ pageDir: dir, stagingRoot: path.join(root, 's'), prepId: 'prep-12345678', sharer } as any);
    const items = askedItemViews(r.askedMatches);
    expect(items.length).toBeGreaterThan(0);
    const email = items.find((i) => i.kind === 'email-address' && i.file === 'page.html' && i.line === 1)!;
    expect(email.excerpt).toContain('dana.smith@example.com');
    expect(items.some((i) => i.kind === 'phone-number' && i.file === 'page.json')).toBe(true);
    for (const i of items) { expect(Object.keys(i).sort()).toEqual(['excerpt', 'file', 'kind', 'line']); expect(i.excerpt.length).toBeLessThanOrEqual(ASKED_EXCERPT_MAX); }
  });
  it('caps the number of items and the length of every excerpt', () => {
    const text = Array.from({ length: 500 }, (_, i) => `mail a${i}@example.com ${'x'.repeat(300)}`).join('\n');
    const items = askedItemViews(findAskedMatches(text, 'page.html'));
    expect(items).toHaveLength(MAX_ASKED_ITEMS);
    for (const i of items) expect(i.excerpt.length).toBeLessThanOrEqual(ASKED_EXCERPT_MAX);
  });
  it('never shows a key that sits on the same line as a personal detail', () => {
    const items = askedItemViews(findAskedMatches('mail dana@example.com key ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'page.html'));
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) expect(i.excerpt).toBe('');
    expect(JSON.stringify(items)).not.toContain('ghp_');
  });
});

describe('replacing one asked item in the staged copy', () => {
  async function prep() {
    const r = await prepareCopy({ pageDir: dir, stagingRoot: path.join(root, 's'), prepId: 'prep-12345678', sharer } as any);
    return r;
  }
  it('changes the staged copy and never the person\'s own page', async () => {
    const r = await prep();
    const own = await fs.readFile(path.join(dir, 'page.html'), 'utf8');
    const out = await replaceAskedItemInStaging({ stagingRoot: path.join(root, 's'), prepId: 'prep-12345678', item: { kind: 'email-address', file: 'page.html', line: 1 }, standIn: 'name@example.com', matches: r.askedMatches });
    expect(out.ok).toBe(true);
    expect(await fs.readFile(path.join(r.stagingDir, 'page.html'), 'utf8')).not.toContain('dana.smith');
    expect(await fs.readFile(path.join(dir, 'page.html'), 'utf8')).toBe(own);
    expect(await fs.readFile(path.join(dir, 'page.md'), 'utf8')).toContain('dana.smith@example.com');
  });
  it('replaces a second identical value elsewhere too (same line, another line, another file)', async () => {
    const r = await prep();
    const out = await replaceAskedItemInStaging({ stagingRoot: path.join(root, 's'), prepId: 'prep-12345678', item: { kind: 'email-address', file: 'page.html', line: 1 }, standIn: 'name@example.com', matches: r.askedMatches });
    expect(out).toMatchObject({ ok: true, replaced: { 'page.html': 2, 'page.md': 1 } });
    expect(await fs.readFile(path.join(r.stagingDir, 'page.md'), 'utf8')).toBe('notes: write to name@example.com');
  });
  it('reports the same value sitting where it cannot be changed (a program file) instead of staying silent', async () => {
    await fs.writeFile(path.join(dir, 'run.js'), '// owner dana.smith@example.com');
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: 'Bills', description: 'd', icon: 'page', connections: [{ id: 'p1', kind: 'program', file: 'run.js', reason: 'x' }] }));
    const r = await prep();
    const out = await replaceAskedItemInStaging({ stagingRoot: path.join(root, 's'), prepId: 'prep-12345678', item: { kind: 'email-address', file: 'page.html', line: 1 }, standIn: 'name@example.com', matches: r.askedMatches });
    expect(out).toMatchObject({ ok: true, notReplaced: ['run.js'] });
    expect(await fs.readFile(path.join(r.stagingDir, 'run.js'), 'utf8')).toContain('dana.smith');   // the hashed program file is left alone
  });
  it('refuses a stand-in that could break the file, a program file target, an unknown item and a bad id', async () => {
    const r = await prep();
    const base = { stagingRoot: path.join(root, 's'), prepId: 'prep-12345678', item: { kind: 'email-address', file: 'page.html', line: 1 }, matches: r.askedMatches };
    expect(await replaceAskedItemInStaging({ ...base, standIn: '"><script>' })).toMatchObject({ ok: false, code: 'BAD_STAND_IN' });
    expect(await replaceAskedItemInStaging({ ...base, standIn: 'a\nb' })).toMatchObject({ ok: false, code: 'BAD_STAND_IN' });
    expect(await replaceAskedItemInStaging({ ...base, standIn: 'x', item: { kind: 'email-address', file: 'run.js', line: 1 } })).toMatchObject({ ok: false, code: 'NOT_REPLACEABLE' });
    expect(await replaceAskedItemInStaging({ ...base, standIn: 'x', item: { kind: 'email-address', file: 'page.html', line: 99 } })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await replaceAskedItemInStaging({ ...base, standIn: 'x', prepId: '../../etc' })).toMatchObject({ ok: false, code: 'BAD_PREP_ID' });
  });
});
