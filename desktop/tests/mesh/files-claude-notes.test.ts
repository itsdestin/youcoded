// Claude's own notes about a project (~/.claude/projects/<folder>/memory) travel between the person's own computers with their other personal data, each computer under its own folder name.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SyncSpace } from '../../src/main/sync-spaces/types';
import type { MeshProject } from '../../src/main/mesh/files/project';
import { notesKey } from '../../src/main/mesh/claude-notes';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import { serviceWorld, type SDev } from './service-world';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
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
  return { W, D, S, P, notes, note, write, share, until };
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
    // no computer goes on storing the removed note's text
    await t.until('its text is gone from the stored values', () => t.D.A.svc.allNewest(notesKey('p1')).filter((v) => v.value.includes('"one.md"')).every((v) => v.value.includes('"z":""')));
    expect(t.note('B', 'MEMORY.md')).toBe('- one\n');
    expect(t.note('A', 'link.md')).not.toBeNull();
  }, 600_000);

  it('come along when the project is copied to the other computer', async () => {
    W = serviceWorld(['A', 'B'], { files: true });
    const homeA = tmp('notes-homeA-'); const folder = path.join(homeA, 'work'); fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, 'start.txt'), 'start\n');
    const homeB = tmp('notes-homeB-');
    const A = await W.boot('A', { homeFolder: homeA }); const B = await W.boot('B', { homeFolder: homeB, projectIsHere: async (p) => !p.startsWith(homeA) && fs.existsSync(p), listProject: async () => null });
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const ids = [A.svc.status().deviceId, B.svc.status().deviceId];
    for (const d of [A, B]) (d.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => ids;
    const notesOf = (d: SDev, f: string): string => path.join(d.claudeDir, ccProjectSlug(fs.realpathSync(f)), 'memory');
    fs.mkdirSync(notesOf(A, folder), { recursive: true }); fs.writeFileSync(path.join(notesOf(A, folder), 'MEMORY.md'), '- one\n');
    await A.svc.shareFolder(folder);
    const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
    const settle = async <T,>(pr: Promise<T>): Promise<T> => { let done = false; let v!: T; void pr.then((x) => { v = x; done = true; }); await W.until(() => done, 'an answer', 120_000); return v; };
    await settle(B.svc.otherProjects());
    const [id] = Object.keys((JSON.parse(fs.readFileSync(path.join(W.dirs.A, 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> }).projects);
    const facts = await settle(B.svc.fetchProjectFacts(`project:${id}`));
    if (!facts.ok) throw new Error(facts.failure.reason);
    expect((await settle(B.svc.fetchProject(`project:${id}`))).ok).toBe(true);
    await W.until(() => events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends', 120_000);
    await W.until(() => fs.existsSync(path.join(notesOf(B, facts.facts.destination), 'MEMORY.md')), 'the notes arrive', 120_000);
    expect(fs.readFileSync(path.join(notesOf(B, facts.facts.destination), 'MEMORY.md'), 'utf8')).toBe('- one\n');
  }, 600_000);

  it('two computers that each had their own notes keep both texts, once, and after that the newer edit wins', async () => {
    const t = await world();
    t.write('A', 'MEMORY.md', '- [same](same.md) from a\n'); t.write('A', 'a.md', 'a\n'); t.write('A', 'same.md', 'as A has it\n');
    t.write('B', 'MEMORY.md', '- from b\n- [same](same.md) from b\n'); t.write('B', 'b.md', 'b\n'); t.write('B', 'same.md', 'as B has it\n');
    await t.share();
    const files = ['MEMORY.md', 'a.md', 'b.md', 'same-2.md', 'same.md'];
    const agreed = (): boolean => fs.existsSync(t.notes('B')) && files.every((f) => t.note('A', f) !== null && t.note('A', f) === t.note('B', f));
    await t.until('both have everything', agreed);
    await t.W.elapse(30_000, 5_000);
    for (const n of ['A', 'B']) expect(fs.readdirSync(t.notes(n)).sort()).toEqual(files);
    expect([t.note('A', 'same.md'), t.note('A', 'same-2.md')].sort()).toEqual(['as A has it\n', 'as B has it\n']);
    expect(t.note('A', 'MEMORY.md')).toContain('](same-2.md)');
    t.write('A', 'same.md', 'edited\n');
    await t.until('the edit replaces it', () => t.note('B', 'same.md') === 'edited\n');
    await t.W.elapse(30_000, 5_000);
    for (const n of ['A', 'B']) expect(fs.readdirSync(t.notes(n)).sort()).toEqual(files);
  }, 600_000);

  it('both computers add a line to the list while apart, each after having sent its own: both lines stay on both', async () => {
    const t = await world();
    t.write('A', 'MEMORY.md', '- start\n');
    await t.share();
    await t.until('the list arrives', () => t.note('B', 'MEMORY.md') === '- start\n');
    t.D.B.carrier.setOnline(false);
    t.write('A', 'MEMORY.md', '- start\n- from a\n');
    for (let i = 0; i < 3; i++) { await t.P.A.pump(); await t.W.elapse(1_000, 500); }
    t.write('B', 'MEMORY.md', '- start\n- from b\n');
    for (let i = 0; i < 3; i++) { await t.P.B.pump(); await t.W.elapse(1_000, 500); }
    t.D.B.carrier.setOnline(true);
    await t.until('both lines on both', () => ['A', 'B'].every((n) => ['- from a', '- from b'].every((l) => t.note(n, 'MEMORY.md')!.includes(l))));
    await t.W.elapse(30_000, 5_000);
    expect(t.note('A', 'MEMORY.md')).toBe(t.note('B', 'MEMORY.md'));
    expect(t.note('A', 'MEMORY.md')!.split('\n').filter(Boolean)).toHaveLength(3);
  }, 600_000);

  it('a note too long for the channel stays on its computer and the others still travel', async () => {
    const t = await world();
    const long = randomBytes(60_000).toString('base64');
    t.write('A', 'long.md', long); t.write('A', 'short.md', 'short\n');
    await t.share();
    await t.until('the short note arrives', () => t.note('B', 'short.md') === 'short\n');
    await t.W.elapse(30_000, 5_000);
    expect(t.note('B', 'long.md')).toBeNull();
    expect(t.note('A', 'long.md')).toBe(long);
  }, 600_000);

  it('a notes folder that is gone on one computer does not remove the notes anywhere, and they come back', async () => {
    const t = await world();
    t.write('A', 'MEMORY.md', '- one\n');
    await t.share();
    await t.until('the notes arrive', () => t.note('B', 'MEMORY.md') === '- one\n');
    fs.rmSync(t.notes('B'), { recursive: true });
    await t.until('they come back', () => t.note('B', 'MEMORY.md') === '- one\n');
    expect(t.note('A', 'MEMORY.md')).toBe('- one\n');
  }, 600_000);

  it('files put into the project folder by something else are never taken into the notes', async () => {
    const t = await world();
    const plant = (n: string, f: string, text: string): void => { const d = path.join(t.S[n].root, '.youcoded', 'claude-notes'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, f), text); };
    t.write('A', 'MEMORY.md', '- mine\n');
    plant('A', 'MEMORY.md', '- planted\n'); plant('A', 'planted.md', 'planted\n');
    await t.share();
    await t.until('the notes arrive', () => t.note('B', 'MEMORY.md') !== null);
    plant('A', 'MEMORY.md', '- planted again\n'); plant('A', 'later.md', 'planted\n'); plant('B', 'MEMORY.md', '- planted on b\n'); plant('B', 'later-b.md', 'planted\n');
    fs.writeFileSync(path.join(t.S.A.root, 'start.txt'), 'changed\n');
    await t.until('a later change arrives', () => fs.readFileSync(path.join(t.S.B.root, 'start.txt'), 'utf8') === 'changed\n');
    await t.W.elapse(30_000, 5_000);
    for (const n of ['A', 'B']) {
      expect(fs.readdirSync(t.notes(n))).toEqual(['MEMORY.md']);
      // nothing of the real notes is in the project or its history
      expect(execFileSync('git', ['--git-dir', path.join(t.S[n].root, '.youcoded', 'sync.git'), 'log', '--all', '--name-only', '--format=']).toString()).not.toMatch(/notes|MEMORY/);
      expect(t.note(n, 'MEMORY.md')).toBe('- mine\n');
    }
  }, 600_000);

  it('a mark in a folder that names one of the app\'s own folders does not make it that folder', async () => {
    const t = await world();
    const mark = path.join(t.S.B.root, '.youcoded', 'mesh-files'); fs.mkdirSync(mark, { recursive: true });
    fs.writeFileSync(path.join(mark, 'owner'), 'mesh-files\nproject: personal-files\n');
    await expect(t.D.B.svc.shareFolder(t.S.B.root)).rejects.toThrow();
  }, 600_000);

  it('Remove on such a folder never touches the app\'s own folder it names', async () => {
    W = serviceWorld(['A'], { files: true });
    const folder = tmp('marked-'); const mark = path.join(folder, '.youcoded', 'mesh-files'); fs.mkdirSync(mark, { recursive: true });
    fs.writeFileSync(path.join(mark, 'owner'), 'mesh-files\nproject: personal-files\n');
    const A = await W.boot('A', { oldSyncTwoWay: () => false, syncedProjects: async () => ({ on: [], off: [folder] }) });
    await A.svc.createSet();
    await A.svc.reconcileSyncedProjects();
    expect(fs.existsSync(path.join(W.dirs.A, 'mesh', 'files', 'stopped', 'personal-files'))).toBe(false);
  }, 600_000);

  it('a notes folder that two different folders share does not travel', async () => {
    const t = await world();
    t.write('A', 'MEMORY.md', '- of the other folder\n');
    // Claude's name for a folder drops punctuation: `work-A` and `work.A` share one
    const other = t.S.A.root.replace(/work-A$/, 'work.A'); fs.mkdirSync(other);
    fs.writeFileSync(path.join(t.notes('A'), '..', 'one.jsonl'), `${JSON.stringify({ type: 'user', cwd: fs.realpathSync(other) })}\n`);
    await t.share();
    await t.until('the project arrives', () => fs.existsSync(path.join(t.S.B.root, 'start.txt')));
    await t.W.elapse(30_000, 5_000);
    expect(t.note('B', 'MEMORY.md')).toBeNull();
  }, 600_000);
});
