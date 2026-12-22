// The "@" list's search, with the bundled ripgrep on a real folder.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findFiles } from '../src/main/artifacts/find-files';

let root: string;
const put = (rel: string) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, 'x');
};

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'find-files-'));
  for (const rel of ['plan.md', 'Budget Plan.xlsx', 'notes/2026/plan-old.txt', 'notes/deep/er/file.txt', 'node_modules/plan/index.js',
    'ignored/plan.log', '.env', '.hidden/plan.md', 'keys/plan.pem', 'native-secrets.json']) put(rel);
  // No .git here on purpose: an ignore file counts in any folder.
  fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('findFiles', () => {
  it('matches any part of the path, best first, skipping ignored, hidden, dependency and key files', async () => {
    const r = await findFiles(root, 'PLAN');
    expect(r.ok).toBe(true);
    expect(r.files).toEqual(['plan.md', 'notes/2026/plan-old.txt', 'Budget Plan.xlsx']);
    expect(r.truncated).toBe(false);
  });

  it('with nothing typed, lists only the top of the folder', async () => {
    const r = await findFiles(root, '');
    expect(r.files).toContain('plan.md');
    expect(r.files).not.toContain('notes/deep/er/file.txt');
    expect(r.files.join()).not.toMatch(/env|secrets|node_modules|ignored/);
  });

  it('never suggests a credential file even when typed by name', async () => {
    expect((await findFiles(root, 'native-secrets')).files).toEqual([]);
    expect((await findFiles(root, '.env')).files).toEqual([]);
  });

  it('a query is words to look for, never a pattern or an option', async () => {
    expect(await findFiles(root, '.*')).toMatchObject({ ok: true, files: [] });
    expect(await findFiles(root, '--files')).toMatchObject({ ok: true, files: [] });
  });

  it('refuses what is not a folder', async () => {
    expect((await findFiles(path.join(root, 'plan.md'), 'a')).ok).toBe(false);
    expect((await findFiles('relative/path', 'a')).ok).toBe(false);
    expect((await findFiles(root, 5)).ok).toBe(false);
  });

  it('stops at the result limit and says there is more', async () => {
    for (let i = 0; i < 120; i++) put(`many/item-${i}.txt`);
    const r = await findFiles(root, 'item-');
    expect(r.files).toHaveLength(50);
    expect(r.truncated).toBe(true);
  });
});
