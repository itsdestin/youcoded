// A shared project's folder goes away (renamed, unplugged) and comes back (fourth live run, E2): it is reported once by reason, stays registered, and sync resumes by itself within a minute, both ways.
// A DIFFERENT folder at that place is never taken over and is reported. Real services, virtual clock.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.cause instanceof Error ? r.cause.message : r.what); } }));
import { serviceWorld } from './service-world';
import { tmp } from './helpers';
vi.setConfig({ testTimeout: 240_000 });

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
beforeEach(() => { reported.length = 0; });
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
const gone = (): string[] => reported.filter((x) => x.startsWith('project-root-gone'));
const live = (cond: () => boolean | Promise<boolean>, what: string): Promise<void> => vi.waitFor(async () => { await W.until(cond, what, 3_000, 500); }, { timeout: 90_000, interval: 300 });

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
  return { A, B, homeA, folderA, folderB };
}
const away = (f: string): string => `${f}-away`;

describe('a shared project folder that goes away and comes back', () => {
  it('while running: reported once, and sync resumes by itself, both ways', async () => {
    const { folderA, folderB } = await setup();
    fs.renameSync(folderA, away(folderA));
    await W.elapse(150_000, 10_000);
    expect(gone().length).toBe(1);                                          // once, not every round
    fs.renameSync(away(folderA), folderA);
    await W.elapse(130_000, 10_000);
    fs.writeFileSync(path.join(folderA, 'x.txt'), 'from A\n'); fs.writeFileSync(path.join(folderB, 'y.txt'), 'from B\n');
    await live(() => fs.existsSync(path.join(folderB, 'x.txt')) && fs.existsSync(path.join(folderA, 'y.txt')), 'both ways again');
  });

  it('after a restart with the folder away: reported once, still registered, picked up by itself when back, both ways', async () => {
    const { folderA, folderB, homeA } = await setup();
    await W.stop('A');
    fs.renameSync(folderA, away(folderA));
    const A2 = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH });
    await W.elapse(130_000, 10_000);
    expect(gone()).toEqual(['project-root-gone:missing']);                  // said once, by reason
    expect(A2.svc.projectShared(folderA)).toBe(false);
    fs.renameSync(away(folderA), folderA);
    await W.elapse(130_000, 10_000);                                        // within a poll
    expect(A2.svc.projectShared(folderA)).toBe(true);
    fs.writeFileSync(path.join(folderA, 'x.txt'), 'from A\n'); fs.writeFileSync(path.join(folderB, 'y.txt'), 'from B\n');
    await live(() => fs.existsSync(path.join(folderB, 'x.txt')) && fs.existsSync(path.join(folderA, 'y.txt')), 'both ways after the restart');
    expect(gone().length).toBe(1);
  });

  it('a folder at that place with no mark of ours is never taken over, and is said so; the real one is picked up when it is back', async () => {
    const { folderA, folderB, homeA } = await setup();
    await W.stop('A');
    fs.renameSync(folderA, away(folderA));
    fs.mkdirSync(folderA); fs.writeFileSync(path.join(folderA, 'stranger.txt'), 'not ours\n');
    const A2 = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH });
    await W.elapse(130_000, 10_000);
    expect(A2.svc.projectShared(folderA)).toBe(false);
    expect(reported).toContain('project-root-gone:history-gone');   // no mark of ours and no history: not adopted, not rebuilt (it cannot be told from the person's own folder whose hidden folder was removed)
    expect(fs.existsSync(path.join(folderA, '.youcoded'))).toBe(false);     // nothing written into it
    expect(fs.existsSync(path.join(folderB, 'stranger.txt'))).toBe(false);
    fs.rmSync(folderA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); fs.renameSync(away(folderA), folderA);
    await W.elapse(130_000, 10_000);
    expect(A2.svc.projectShared(folderA)).toBe(true);
  });

  it('a running project whose folder is renamed away with NO peer traffic and no file event is reported once within 90 seconds, and resumes on return', async () => {
    // WHY alone and quiet (fifth live run, R7a): nothing but the folder itself changes, so no round is started by a peer or by a file event; only the service's own look can notice
    W = serviceWorld(['A'], { files: true });
    const homeA = tmp('homeA-'); const folderA = path.join(homeA, 'proj'); fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'one\n');
    const A = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH });
    await A.svc.createSet(); await A.svc.shareFolder(folderA);
    await W.elapse(10_000, 5_000);
    reported.length = 0;
    fs.renameSync(folderA, away(folderA));
    await W.elapse(90_000, 5_000);
    expect(gone()).toEqual(['project-root-gone:missing']);
    expect(A.svc.projectShared(folderA)).toBe(true);                        // stays registered
    fs.renameSync(away(folderA), folderA);
    await W.elapse(70_000, 5_000);
    fs.writeFileSync(path.join(folderA, 'later.txt'), 'x');
    await W.elapse(5_000, 5_000);
    expect(gone().length).toBe(1);
    // a second disappearance is reported again (the first one was cleared by the return)
    fs.renameSync(folderA, away(folderA)); await W.elapse(90_000, 5_000);
    expect(gone().length).toBe(2);
  });

  it('the hidden folder removed from a running project (git clean): reported once as history-gone, nothing is rebuilt or written, the files are untouched, and the project stays registered', async () => {
    const { A, folderA, folderB } = await setup();
    reported.length = 0;
    fs.rmSync(path.join(folderA, '.youcoded'), { recursive: true, force: true });
    await W.elapse(130_000, 10_000);
    expect(gone()).toEqual(['project-root-gone:history-gone']);
    expect(fs.existsSync(path.join(folderA, '.youcoded'))).toBe(false);         // not rebuilt on a guess
    expect(fs.readFileSync(path.join(folderA, 'a.txt'), 'utf8')).toBe('one\n');  // the person's files are untouched
    expect(fs.existsSync(path.join(folderB, 'a.txt'))).toBe(true);               // and nothing was deleted on the peer
    expect(A.svc.projectShared(folderA)).toBe(true);
  });
  it('the minute-look is one run at a time: two callers share it', async () => {
    const { A } = await setup();
    const svc = A.svc.projectOwner as unknown as { recheckAbsent: () => Promise<void> };
    const first = svc.recheckAbsent(); expect(svc.recheckAbsent()).toBe(first); await first;
  });
});
