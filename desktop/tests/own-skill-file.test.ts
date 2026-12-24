import { describe, it, expect, vi, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';

// WHY hoisted: the reader resolves the home folder when it is imported.
const home = vi.hoisted(() => {
  const fsx = require('fs'); const osx = require('os'); const p = require('path');
  const dir = fsx.mkdtempSync(p.join(osx.tmpdir(), 'own-skill-'));
  process.env.HOME = dir; process.env.USERPROFILE = dir;
  return dir as string;
});
import { readComponent } from '../src/main/marketplace-file-reader';

afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('reading your own skill', () => {
  it('reads it from your skills folder', async () => {
    const dir = path.join(home, '.claude', 'skills', 'weekly');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'List my week.');
    await expect(readComponent({ pluginId: '', kind: 'skill', name: 'weekly' }, async () => [])).resolves.toMatchObject({ content: 'List my week.', source: 'local' });
  });
  it('only for no plugin, so a store plugin of the same name never shows it; and never outside that folder', async () => {
    await expect(readComponent({ pluginId: 'weekly', kind: 'skill', name: 'weekly' }, async () => [])).rejects.toThrow();
    await expect(readComponent({ pluginId: '', kind: 'skill', name: '../skills/weekly' }, async () => [])).rejects.toThrow('Skill not found');
  });
});
