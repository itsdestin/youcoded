// A garbled project index must not break Projects for good: a copy is kept, the notice is raised, and it starts fresh.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProjects, upsertProject, readIndex } from '../../src/main/artifacts/central-index';
import { takeSetAsideFile } from '../../src/main/store-file';

let dir: string;
let file: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-index-')); file = path.join(dir, 'youcoded-projects-index.json'); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const copies = () => fs.readdirSync(dir).filter((n) => n.includes('.damaged-'));

describe('a damaged project index', () => {
  it('reads as empty, keeps a private copy and says so', async () => {
    fs.writeFileSync(file, '{"$schema":1,"projects":[{"id":');
    expect(await listProjects(dir)).toEqual([]);
    expect(copies()).toHaveLength(1);
    expect(takeSetAsideFile('window')?.file).toBe(file);
  });

  it('is written fresh by the next change', async () => {
    fs.writeFileSync(file, 'garbage');
    await upsertProject(dir, { id: 'p1', name: 'p', path: '/p' } as any);
    expect((await readIndex(dir)).projects.map((p) => p.id)).toEqual(['p1']);
  });

  it('treats an empty file as no projects', async () => {
    fs.writeFileSync(file, '');
    expect(await listProjects(dir)).toEqual([]);
  });

  it('leaves alone a file it can parse but does not understand', async () => {
    fs.writeFileSync(file, '{"newer":true}');
    await expect(upsertProject(dir, { id: 'p1' } as any)).rejects.toThrow(/format this version/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"newer":true}');
  });
});
