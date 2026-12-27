// Claude's own notes about a project (~/.claude/projects/<folder>/memory) travel with the synced project, each computer under its own folder name.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SyncSpace } from '../../src/main/sync-spaces/types';
import type { MeshProject } from '../../src/main/mesh/files/project';
import { ccProjectSlug } from '../../src/main/slug-encoding';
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
    // (a different folder on each computer, so Claude's name for it differs)
    const root = path.join(tmp(`notes-${n}-`), `work-${n}`); fs.mkdirSync(root, { recursive: true });
    if (n === 'A') fs.writeFileSync(path.join(root, 'start.txt'), 'start\n');
    S[n] = { id: 'project:p1', kind: 'project', root };
  }
  const notes = (n: string): string => path.join(D[n].claudeDir, ccProjectSlug(fs.realpathSync(S[n].root)), 'memory');
  const note = (n: string, f: string): string | null => { const at = path.join(notes(n), f); return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null; };
  const write = (n: string, f: string, text: string): void => { fs.mkdirSync(notes(n), { recursive: true }); fs.writeFileSync(path.join(notes(n), f), text); };
  const share = async (): Promise<void> => { for (const n of ['A', 'B']) P[n] = await D[n].svc.registerProject(S[n], 'p1'); };
  const until = (what: string, when: () => boolean): Promise<unknown> => W.until(async () => { for (const n of ['A', 'B']) await P[n].pump(); await W.elapse(1_000, 500); return when(); }, what, 120_000);
  return { D, S, notes, note, write, share, until };
}

describe("Claude's notes about a project", () => {
  it('travel to the other computer under its own folder name, with later edits and removals', async () => {
    const t = await world();
    t.write('A', 'MEMORY.md', '- one\n'); t.write('A', 'one.md', 'first\n'); t.write('A', 'notes.txt', 'not a note\n');
    fs.writeFileSync(path.join(t.D.A.claudeDir, '..', 'settings.json'), '{}');
    fs.symlinkSync(path.join(t.D.A.claudeDir, '..', 'settings.json'), path.join(t.notes('A'), 'link.md'));
    await t.share();
    await t.until('the notes arrive', () => t.note('B', 'one.md') === 'first\n' && t.note('B', 'MEMORY.md') === '- one\n');
    expect(fs.readdirSync(t.notes('B')).sort()).toEqual(['MEMORY.md', 'one.md']);
    t.write('B', 'one.md', 'second\n');
    await t.until('the edit comes back', () => t.note('A', 'one.md') === 'second\n');
    fs.rmSync(path.join(t.notes('A'), 'one.md'));
    await t.until('the removal arrives', () => t.note('B', 'one.md') === null);
    expect(t.note('B', 'MEMORY.md')).toBe('- one\n');
    expect(t.note('A', 'link.md')).not.toBeNull();
  }, 600_000);

  it('both computers wrote notes apart: the lists are joined and different files are both kept', async () => {
    const t = await world();
    await t.share();
    await t.until('the project arrives', () => fs.existsSync(path.join(t.S.B.root, 'start.txt')));
    t.write('A', 'MEMORY.md', '- from a\n'); t.write('A', 'a.md', 'a\n'); t.write('A', 'same.md', 'as A has it\n');
    t.write('B', 'MEMORY.md', '- from b\n'); t.write('B', 'b.md', 'b\n'); t.write('B', 'same.md', 'as B has it\n');
    const all = (n: string): string[] => fs.readdirSync(t.notes(n)).filter((f) => f.startsWith('same')).map((f) => t.note(n, f)!).sort();
    await t.until('both have everything', () => ['A', 'B'].every((n) => t.note(n, 'a.md') === 'a\n' && t.note(n, 'b.md') === 'b\n' && all(n).length === 2 && (t.note(n, 'MEMORY.md') ?? '').includes('- from a') && (t.note(n, 'MEMORY.md') ?? '').includes('- from b')));
    expect(all('A')).toEqual(['as A has it\n', 'as B has it\n']);
    expect(all('B')).toEqual(all('A'));
  }, 600_000);

  it('a project folder moved on one computer does not remove the notes anywhere', async () => {
    const t = await world();
    t.write('A', 'MEMORY.md', '- one\n');
    await t.share();
    await t.until('the notes arrive', () => t.note('B', 'MEMORY.md') === '- one\n');
    fs.rmSync(t.notes('B'), { recursive: true });
    await t.until('they are put back', () => t.note('B', 'MEMORY.md') === '- one\n');
    expect(t.note('A', 'MEMORY.md')).toBe('- one\n');
  }, 600_000);
});
