// Re-setup after a project's hidden history was lost (owner deck project-copy-3 Q-5) and the list of things that need a person (Q-1).
// Real services, virtual clock. The promise tested: setting up again can never delete or overwrite anything on any device.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.cause instanceof Error ? r.cause.message : r.what); } }));
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
beforeEach(() => { reported.length = 0; });
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
const live = (cond: () => boolean | Promise<boolean>, what: string): Promise<void> => vi.waitFor(async () => { await W.until(cond, what, 3_000, 500); }, { timeout: 90_000, interval: 300 });
const rd = (f: string, rel: string): string | null => { try { return fs.readFileSync(path.join(f, rel), 'utf8'); } catch { return null; } };
const names = (f: string): string[] => fs.readdirSync(f).filter((n) => n !== '.youcoded').sort();
const allBytes = (f: string): string[] => names(f).map((n) => fs.readFileSync(path.join(f, n), 'utf8')).sort();

async function setup() {
  W = serviceWorld(['A', 'B'], { files: true });
  const homeA = tmp('homeA-'); const folderA = path.join(homeA, 'proj'); fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'one\n');
  const A = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH }); const B = await W.boot('B', { projectWatch: WATCH });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  await A.svc.shareFolder(folderA);
  const ids = JSON.parse(fs.readFileSync(path.join(W.dirs.A, 'mesh', 'files', 'project-ids.json'), 'utf8')) as { projects: Record<string, string> };
  const id = Object.keys(ids.projects)[0];
  const folderB = path.join(tmp('B-'), 'work'); fs.mkdirSync(folderB, { recursive: true });
  await B.svc.registerProject({ id: `project:${id}`, kind: 'project', root: folderB }, id);
  await live(() => fs.existsSync(path.join(folderB, 'a.txt')), 'the first file reaches B');
  return { A, B, id, folderA, folderB };
}

describe.each([['A', 'B'], ['B', 'A']] as Array<['A' | 'B', 'A' | 'B']>)('%s loses its hidden history; %s keeps working meanwhile', (lost, kept) => {
  it('set up again: nothing is deleted or overwritten anywhere; both versions of a clash are kept; a file the other device removed meanwhile comes back there', async () => {
    const s = await setup();
    const dev = { A: s.A, B: s.B } as const; const dir = { A: s.folderA, B: s.folderB } as const;
    fs.rmSync(path.join(dir[lost], '.youcoded'), { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });                 // the history is gone; the files stay
    await W.elapse(150_000, 10_000);
    expect(reported).toContain('project-root-gone:history-gone');
    const rows = await dev[lost].svc.projectAttention();
    expect(rows.find((r) => r.id === s.id)?.attention.map((a) => a.reason)).toEqual(['project-root-gone:history-gone']);
    // meanwhile, on the other device: a new file, a file that clashes, and a removal of a file the lost one still has
    fs.writeFileSync(path.join(dir[kept], 'onlyKept.txt'), 'kept side\n'); fs.writeFileSync(path.join(dir[kept], 'both.txt'), 'kept version\n'); fs.rmSync(path.join(dir[kept], 'a.txt'));
    fs.writeFileSync(path.join(dir[lost], 'onlyLost.txt'), 'lost side\n'); fs.writeFileSync(path.join(dir[lost], 'both.txt'), 'lost version\n');
    await W.elapse(30_000, 5_000);
    await dev[lost].svc.resetupProject(s.id);
    const fine = (): boolean => {
      const a = allBytes(dir[lost]); const b = allBytes(dir[kept]);
      return JSON.stringify(a) === JSON.stringify(b) && ['one\n', 'kept side\n', 'lost side\n', 'kept version\n', 'lost version\n'].every((x) => a.includes(x));
    };
    await live(fine, 'both devices hold every file and both versions of the clash');
    expect(names(dir[lost])).toEqual(names(dir[kept]));
    expect(rd(dir[kept], 'a.txt')).toBe('one\n');                                                     // came back on the device that had removed it (accepted: removal never wins against a re-setup)
    expect(names(dir[lost]).filter((n) => n.startsWith('both')).length).toBe(2);                      // the name plus one copy
    expect((await dev[lost].svc.projectAttention()).find((r) => r.id === s.id)?.attention).toEqual([]);
    // and it is an ordinary shared project afterwards
    fs.writeFileSync(path.join(dir[lost], 'later.txt'), 'later\n'); await live(() => fs.existsSync(path.join(dir[kept], 'later.txt')), 'a later edit still syncs');
  });
});

describe('re-setup refusals and the list of problems for absent projects', () => {
  it('a project with a fine history, an unknown id: refused; a renamed-away folder is listed (not running) and clears when back; the screen layer reads it', async () => {
    const s = await setup();
    await expect(s.A.svc.resetupProject(s.id)).rejects.toThrow('resetup-refused:not-needed');
    await expect(s.A.svc.resetupProject('nope')).rejects.toThrow('resetup-refused:unknown-project');
    let pokes = 0; const stop = s.A.svc.onProjectAttention(() => { pokes++; });
    fs.renameSync(s.folderA, `${s.folderA}-away`);
    await W.elapse(150_000, 10_000);
    expect(pokes).toBeGreaterThan(0);
    const ui = new MeshDevicesUi(s.A.svc);
    const r = await ui.syncProblems();
    if (!r.ok) throw new Error(`syncProblems failed: ${reported.join(' / ')}`);
    expect(r.ok && r.projects.map((p) => [p.project, p.items.map((i) => i.reason)])).toEqual([[s.id, ['project-root-gone:missing']]]);
    const bad = await ui.resetupProject(s.id);
    expect(bad.ok).toBe(false);                                                                       // the folder is not there: refused, nothing created
    expect(fs.existsSync(s.folderA)).toBe(false);
    fs.renameSync(`${s.folderA}-away`, s.folderA);
    await W.elapse(130_000, 10_000);
    expect((await s.A.svc.projectAttention()).find((x) => x.id === s.id)?.attention).toEqual([]);
    stop();
  });
});

describe('which chats belong to a synced project', () => {
  it('lists the chat ids and the folder names the chats carry, for every registered project, leaving out deleted chats', async () => {
    const s = await setup();
    vi.spyOn(s.A.svc as unknown as { chats(): Promise<unknown[]> }, 'chats').mockResolvedValue([
      { chatId: 'c1', project: s.folderA, deleted: false }, { chatId: 'c2', project: '/somewhere/else', deleted: false }, { chatId: 'c3', project: s.folderA, deleted: true },
    ]);
    const rows = await s.A.svc.projectChats();
    expect(rows).toEqual([{ id: s.id, folder: expect.any(String), chatIds: ['c1'], recorded: [s.folderA] }]);
  });
});

describe('how fast a re-setup joins', () => {
  it('with the other device online, both hold every file within a minute of the project clock (it asks at once instead of waiting for a timer)', async () => {
    const s = await setup();
    // WHY maxRetries: B's own history may still be finishing a write for the file it just received, and a delete that meets it says ENOTEMPTY; the product copes (a half-made folder has no marker, so it reads as "history gone" and the re-setup runs)
    fs.rmSync(path.join(s.folderB, '.youcoded'), { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    await W.elapse(150_000, 10_000);
    fs.writeFileSync(path.join(s.folderA, 'meanwhile.txt'), 'm\n'); fs.writeFileSync(path.join(s.folderB, 'mine.txt'), 'b\n');
    await s.B.svc.resetupProject(s.id);
    const t0 = W.clock.now();
    await live(() => fs.existsSync(path.join(s.folderB, 'meanwhile.txt')) && fs.existsSync(path.join(s.folderA, 'mine.txt')), 'joined');
    const waited = W.clock.now() - t0;
    expect(waited).toBeLessThanOrEqual(60_000);
  });
});

describe('the chat ids the screens compare', () => {
  it('a chat has the same id in the Resume list facts and in the sync problems list', async () => {
    const s = await setup();
    const row = { chatId: 'claude-code:abc-123', project: s.folderA, deleted: false, versions: [], hostDevice: 'x'.repeat(32), title: 't', lastUsedMs: 1, model: null, runtime: 'claude-code' };
    vi.spyOn(s.A.svc as unknown as { chats(): Promise<unknown[]> }, 'chats').mockResolvedValue([row]);
    const ui = new MeshDevicesUi(s.A.svc);
    fs.renameSync(s.folderA, `${s.folderA}-away`);                                   // a problem, so the project is listed
    await W.elapse(150_000, 10_000);
    const facts = await ui.chatFacts(); const problems = await ui.syncProblems();
    expect(facts?.map((f) => f.chatId)).toEqual(['claude-code:abc-123']);
    expect(problems.ok && problems.projects[0].chatIds).toEqual(facts!.map((f) => f.chatId));
  });
});
