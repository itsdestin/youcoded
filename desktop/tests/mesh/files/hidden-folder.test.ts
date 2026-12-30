// What a project's hidden folder may be: a folder from elsewhere can bring its own.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';
import { tmp } from '../helpers';

/** A folder next to the project, with something in it that must stay. */
function beside(): string {
  const dir = tmp('beside');
  for (const sub of ['tmp', 'out', 'in', 'parked']) { fs.mkdirSync(path.join(dir, sub)); fs.writeFileSync(path.join(dir, sub, 'keep'), 'keep\n'); }
  return dir;
}
const listed = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();

describe('a hidden folder that leads elsewhere', () => {
  it.each(['.youcoded', '.youcoded/sync.git', '.youcoded/mesh-files', '.youcoded/mesh-files/out', '.youcoded/mesh-files/tmp'])('a link at %s: not shared, and nothing outside is touched', async (at) => {
    const w = new FilesWorld(['A']); const other = beside(); const before = listed(other);
    const root = path.join((w as any).base, 'A', 'work'); const link = path.join(root, ...at.split('/'));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(other, link, 'junction');
    await expect(w.device('A')).rejects.toMatchObject({ syncErrorCode: 'sync-repo-untrusted' });
    expect(listed(other)).toEqual(before);
  });
  it('saved names that point outside the project are forgotten', async () => {
    const w = new FilesWorld(['A']); await w.device('A');
    const project = w.devs.get('A')!.project as any;
    const file = path.join(w.devs.get('A')!.root, '.youcoded', 'mesh-files', 'state.json');
    fs.writeFileSync(file, JSON.stringify({ peerHeads: {}, refused: {}, diverged: {}, noted: [],
      toTrash: { '../x': 'a', 'a/../../x': 'a', '.youcoded/sync.git/config': 'a', 'ok.txt': 'a', '.youcoded/comments/ok.txt.json': 'a' },
      held: { '/x': { base: '', why: 'blocked' }, 'd/ok.txt': { base: '', why: 'blocked' } }, leftOut: [{ path: '.git/x', why: 'link' }, { path: 'sub/', why: 'repository' }] }));
    project.loaded = false; await project.loadState();
    expect(Object.keys(project.state.toTrash)).toEqual(['ok.txt', '.youcoded/comments/ok.txt.json']);
    expect(Object.keys(project.state.held)).toEqual(['d/ok.txt']);
    expect(project.state.leftOut).toEqual([{ path: 'sub/', why: 'repository' }]);
  });
});
