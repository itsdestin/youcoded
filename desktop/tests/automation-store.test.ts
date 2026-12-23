// Automations on disk (finishing Pages, step 4): settings, run history, and the counts behind the daily
// limit and the monthly use.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AutomationStore, MAX_RUNS_KEPT, type StoredAutomation, type StoredRun } from '../src/main/automations/automation-store';

let root: string;
// WHY a fixed path per test: a store's save is queued, and one still queued when a test ends must not write
// into the next test's folder.
let dir: () => string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'automations-'));
  const fixed = path.join(root, 'automations');
  dir = () => fixed;
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

const job = (id: string, over: Partial<StoredAutomation> = {}): StoredAutomation => ({
  id, name: id, instruction: 'do it', links: [], start: { kind: 'button', label: 'Run' }, model: 'm', subscription: true,
  tools: [], whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new',
  unlisted: { sites: 'never', commands: 'never' }, devices: [], notify: { needs: false, news: false, fails: false },
  enabled: true, ...over,
});
const run = (id: string, startedAt: number, over: Partial<StoredRun> = {}): StoredRun =>
  ({ id, startedAt, outcome: 'done', summary: 's', tokens: 0, ...over });

// Local noon and local 23:59 on one day, and local 00:01 on the next: the limit follows this device's clock.
const noon = new Date(2026, 10, 14, 12, 0).getTime();
const lateNight = new Date(2026, 10, 14, 23, 59).getTime();
const nextDay = new Date(2026, 10, 15, 0, 1).getTime();
const nextMonth = new Date(2026, 11, 1, 9, 0).getTime();

describe('automation store', () => {
  it('keeps saved automations across a restart and replaces one saved again', async () => {
    const a = new AutomationStore(dir);
    await a.save(job('one'));
    await a.save(job('two'));
    await a.save(job('one', { name: 'renamed' }));
    await a.whenSaved();
    const b = new AutomationStore(dir);
    expect((await b.list()).map((j) => [j.id, j.name])).toEqual([['one', 'renamed'], ['two', 'two']]);
  });

  it('refuses an id that could name a folder outside its own', async () => {
    const s = new AutomationStore(dir);
    await expect(s.save(job('../escape'))).rejects.toThrow();
    await expect(s.startRun('one', run('../../x', noon))).rejects.toThrow();
  });

  it('deleting an automation removes its settings, its counts and its saved runs', async () => {
    const s = new AutomationStore(dir);
    await s.save(job('one'));
    await s.startRun('one', run('r1', noon));
    await s.whenSaved();
    expect(existsSync(path.join(dir(), 'runs', 'one', 'r1.json'))).toBe(true);
    await s.remove('one');
    await s.whenSaved();
    expect(await s.list()).toEqual([]);
    expect(existsSync(path.join(dir(), 'runs', 'one'))).toBe(false);
    expect((await s.counts('one', noon)).runsToday).toBe(0);
  });

  it('unlinking a deleted page leaves the automation and its other links', async () => {
    const s = new AutomationStore(dir);
    await s.save(job('one', { links: [{ kind: 'page', id: 'p1', name: 'A' }, { kind: 'page', id: 'p2', name: 'B' }, { kind: 'project', id: 'p1', name: 'P' }] }));
    await s.unlinkPage('p1');
    expect((await s.get('one'))!.links.map((l) => `${l.kind}:${l.id}`)).toEqual(['page:p2', 'project:p1']);
  });

  it('counts a run on the day it starts and starts again at local midnight', async () => {
    const s = new AutomationStore(dir);
    await s.startRun('one', run('r1', noon));
    await s.startRun('one', run('r2', lateNight));
    expect((await s.counts('one', lateNight)).runsToday).toBe(2);
    expect((await s.counts('one', nextDay)).runsToday).toBe(0);
    await s.whenSaved();
    // The count survives a restart on the same day.
    const again = new AutomationStore(dir);
    await again.startRun('one', run('r3', nextDay));
    expect((await again.counts('one', nextDay)).runsToday).toBe(1);
  });

  it("adds up a month's use and starts again the next month", async () => {
    const s = new AutomationStore(dir);
    await s.save(job('one'));
    await s.addUsage('one', 0.25, 1000, noon);
    await s.addUsage('one', 0.5, 500, nextDay);
    expect(await s.counts('one', nextDay)).toMatchObject({ dollars: 0.75, tokens: 1500 });
    expect(await s.counts('one', nextMonth)).toMatchObject({ dollars: 0, tokens: 0 });
  });

  it('lists runs newest first, shows a later state of a run, and keeps only the newest', async () => {
    const s = new AutomationStore(dir);
    await s.save(job('one'));
    for (let i = 0; i < MAX_RUNS_KEPT + 3; i++) await s.startRun('one', run(`r${i}`, noon + i * 1000, { outcome: 'running' }));
    await s.updateRun('one', run(`r${MAX_RUNS_KEPT + 2}`, noon + (MAX_RUNS_KEPT + 2) * 1000, { outcome: 'done', summary: 'finished' }));
    const list = await s.runs('one');
    expect(list).toHaveLength(MAX_RUNS_KEPT);
    expect(list[0]).toMatchObject({ id: `r${MAX_RUNS_KEPT + 2}`, outcome: 'done', summary: 'finished' });
    expect(list.at(-1)!.id).toBe('r3');
  });

  it("keeps a run's saved conversation as long as its record, and removes both together", async () => {
    const s = new AutomationStore(dir);
    await s.save(job('one'));
    const runsDir = path.join(dir(), 'runs', 'one');
    for (let i = 0; i < MAX_RUNS_KEPT + 2; i++) {
      await s.startRun('one', run(`r${i}`, noon + i * 1000));
      await s.whenSaved();
      writeFileSync(path.join(runsDir, `r${i}.jsonl`), '{}\n');
    }
    await s.startRun('one', run('last', noon + 10_000_000));
    await s.whenSaved();
    expect(await s.runs('one')).toHaveLength(MAX_RUNS_KEPT);
    // The newest runs still have their conversations; the trimmed ones lost record and conversation alike.
    expect(existsSync(path.join(runsDir, `r${MAX_RUNS_KEPT + 1}.jsonl`))).toBe(true);
    expect(existsSync(path.join(runsDir, 'r0.json'))).toBe(false);
    expect(existsSync(path.join(runsDir, 'r0.jsonl'))).toBe(false);
  });

  it('a run ending after its automation was deleted writes nothing back', async () => {
    const s = new AutomationStore(dir);
    await s.save(job('one'));
    await s.startRun('one', run('r1', noon));
    await s.remove('one');
    await s.updateRun('one', run('r1', noon, { outcome: 'done' }));
    await s.addUsage('one', 1, 100, noon);
    await s.whenSaved();
    expect(existsSync(path.join(dir(), 'runs', 'one'))).toBe(false);
    expect(await s.counts('one', noon)).toMatchObject({ dollars: 0, tokens: 0 });
  });
});

describe('automation store when the disk lets it down', () => {
  it('keeps a damaged list aside instead of saving over it', async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(path.join(dir(), 'jobs.json'), '{"v":1,"jobs":[{"id":"one"');
    const a = new AutomationStore(dir);
    await a.save(job('two'));
    await a.whenSaved();
    const aside = readdirSync(dir()).find((n) => n.startsWith('jobs.json.damaged-'));
    expect(aside && readFileSync(path.join(dir(), aside), 'utf8')).toContain('"id":"one"');
  });

  it('does not take a list it could not read for an empty one', async () => {
    mkdirSync(path.join(dir(), 'jobs.json'), { recursive: true }); // reading a folder fails, and not with "missing"
    const a = new AutomationStore(dir);
    await expect(a.list()).rejects.toThrow();
    rmSync(path.join(dir(), 'jobs.json'), { recursive: true });
    writeFileSync(path.join(dir(), 'jobs.json'), JSON.stringify({ v: 1, jobs: [job('one')] }));
    expect((await a.list()).map((j) => j.id)).toEqual(['one']);
  });

  it('says so when a save did not reach the disk', async () => {
    const a = new AutomationStore(dir);
    await a.list();
    writeFileSync(dir(), 'a file where the folder should be');
    await expect(a.save(job('one'))).rejects.toThrow();
  });

  it('keeps an automation and its runs when deleting it cannot be written', async () => {
    const a = new AutomationStore(dir);
    await a.save(job('one'));
    await a.startRun('one', run('r1', noon));
    await a.whenSaved();
    // A folder where jobs.json is to be written: only that file cannot be replaced.
    rmSync(path.join(dir(), 'jobs.json'));
    mkdirSync(path.join(dir(), 'jobs.json', 'x'), { recursive: true });
    await expect(a.remove('one')).rejects.toThrow();
    expect((await a.list()).map((j) => j.id)).toEqual(['one']);
    expect((await a.runs('one')).map((r) => r.id)).toEqual(['r1']);
  });
});
