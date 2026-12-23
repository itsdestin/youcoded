// The Home project's `.claude` folder is the every-project one: its file was listed under both headings.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let home: string;
let listContext: typeof import('../src/main/project-context').listContext;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-home-ctx-'));
  fs.mkdirSync(path.join(home, '.claude', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'everywhere');
  fs.writeFileSync(path.join(home, '.claude', 'rules', 'a.md'), 'rule');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.resetModules();
  ({ listContext } = await import('../src/main/project-context'));
});
afterAll(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });

describe('the Home project', () => {
  it('lists the every-project instructions once, under Global', async () => {
    const groups = await listContext(home);
    const files = (scope: string) => groups.find((g) => g.scope === scope)?.files.map((f) => path.relative(home, f.absolutePath)) ?? [];
    expect(files('global')).toContain(path.join('.claude', 'CLAUDE.md'));
    expect(files('global')).toContain(path.join('.claude', 'rules', 'a.md'));
    expect(files('project')).toEqual([]);
  });
});
