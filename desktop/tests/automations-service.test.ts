// The automations service: the schedule check, what a page may start, and deleting a page's automations.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AutomationsService } from '../src/main/automations/automations-service';
import type { EngineRun } from '../src/main/automations/automation-runner';
import type { AutomationSummary } from '../src/shared/automation-types';

let root: string;
let clock: number;
let started: EngineRun[];
let sent: AutomationSummary[][];
let svc: AutomationsService;

const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime();

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'automations-service-'));
  const dir = path.join(root, 'automations');
  clock = at(14, 6, 59);
  started = []; sent = [];
  svc = new AutomationsService({
    dir: () => dir, now: () => clock, broadcast: (jobs) => { sent.push(jobs); },
    // An engine whose runs end at once, so the next start is never "still running".
    engineFor: () => (run) => { started.push(run); return { done: Promise.resolve({ summary: 'ok' }), stop: () => {} }; },
  });
});
afterEach(async () => { svc.stop(); await svc.store.whenSaved(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

const job = (over: Partial<AutomationSummary> = {}): AutomationSummary => ({
  id: 'one', name: 'One', instruction: 'do it', links: [], start: { kind: 'schedule', every: 'day', at: '7:00' }, model: 'm', subscription: true,
  tools: [], whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'both',
  unlisted: { sites: 'never', commands: 'never' }, devices: [], notify: { needs: false, news: false, fails: false },
  enabled: true, usage: { dollars: 0, tokens: 0 }, ...over,
});
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); await svc.store.whenSaved(); };

describe('automations service', () => {
  it('stops a running automation and keeps it, switch and history as they were', async () => {
    let ended = false;
    const going = new AutomationsService({
      dir: () => path.join(root, 'going'), now: () => clock, broadcast: () => {},
      engineFor: () => () => ({ done: new Promise(() => {}), stop: () => { ended = true; } }),
    });
    await going.save(job({ start: { kind: 'button', label: 'Run' } }));
    await going.runNow('one');
    const after = await going.stopRuns('one');
    expect(ended).toBe(true);
    expect(after[0]).toMatchObject({ enabled: true });
    expect(after[0].going).toBeFalsy();
    await expect.poll(async () => (await going.runs('one'))[0].outcome).toBe('stopped');
    going.stop();
    await going.store.whenSaved();
  });

  it('shows screens the switch as runs now see it when saving it fails', async () => {
    await svc.save(job());
    await settle();
    const dir = path.join(root, 'automations');
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'a file where the folder should be');
    sent.length = 0;
    await expect(svc.setEnabled('one', false)).rejects.toThrow();
    await expect.poll(() => sent.at(-1)?.[0].enabled).toBe(false);
    rmSync(dir);
  });

  it('starts a scheduled automation when its time comes, once', async () => {
    await svc.save(job());
    await svc.tick();
    expect(started).toHaveLength(0);
    clock = at(14, 7, 0);
    await svc.tick();
    clock += 30_000;
    await svc.tick();
    expect(started).toHaveLength(1);
  });

  it('never starts a paused automation or one without a schedule', async () => {
    await svc.save(job({ enabled: false }));
    await svc.save(job({ id: 'two', start: { kind: 'button', label: 'Run' } }));
    clock = at(14, 7, 0);
    await svc.tick();
    expect(started).toHaveLength(0);
  });

  it('a time missed while closed runs once, skips, or uses its other instructions, as the automation says', async () => {
    await svc.save(job({ id: 'run', late: 'run' }));
    await svc.save(job({ id: 'skip', late: 'skip' }));
    await svc.save(job({ id: 'other', late: 'fallback', lateFallback: 'Only look at today.' }));
    clock = at(16, 9, 40); // two days later: two missed times each, counted once
    await svc.tick();
    await settle();
    expect(started.map((r) => [r.job.id, r.instruction]).sort()).toEqual([['other', 'Only look at today.'], ['run', 'do it']]);
    expect((await svc.runs('skip'))[0]).toMatchObject({ outcome: 'missed', when: 'Today at 7:00' });
  });

  it('"run at another time" waits for that time', async () => {
    await svc.save(job({ late: 'later', lateAt: '18:00' }));
    clock = at(14, 9, 40);
    await svc.tick();
    expect(started).toHaveLength(0);
    clock = at(14, 18, 0);
    await svc.tick();
    expect(started).toHaveLength(1);
  });

  it('times that came due before the app opened count as missed', async () => {
    await svc.save(job());
    clock = at(14, 9, 0);
    await svc.startSchedule(at(14, 6, 0));
    await settle();
    expect(started).toHaveLength(1);
  });

  it('a page starts only an automation linked to it', async () => {
    await svc.save(job({ start: { kind: 'button', label: 'Run' }, links: [{ kind: 'page', id: 'p1', name: 'A' }] }));
    expect(await svc.startFromPage('other', 'one', { kind: 'button' })).toMatchObject({ started: false, why: 'missing' });
    expect(await svc.startFromPage('p1', 'one', { kind: 'button' })).toMatchObject({ started: true });
    // By name too: a page's button is written against the name the person sees.
    expect(await svc.startFromPage('p1', 'One', { kind: 'button' })).toMatchObject({ started: true });
    expect(await svc.startFromPage('other', 'One', { kind: 'button' })).toMatchObject({ started: false });
  });

  it("a page's event starts the linked automations waiting for that event, with its information as data", async () => {
    await svc.save(job({ start: { kind: 'event', event: 'list-changed' }, links: [{ kind: 'page', id: 'p1', name: 'A' }] }));
    await svc.save(job({ id: 'two', start: { kind: 'event', event: 'list-changed' }, links: [{ kind: 'page', id: 'p2', name: 'B' }] }));
    await svc.eventFromPage('p1', 'list-changed', '{"items":3}');
    expect(started.map((r) => [r.job.id, r.instruction, r.eventData])).toEqual([['one', 'do it', '{"items":3}']]);
  });

  it('deleting a page deletes the automations chosen and unlinks the ones kept', async () => {
    await svc.save(job({ id: 'gone', links: [{ kind: 'page', id: 'p1', name: 'A' }] }));
    await svc.save(job({ id: 'kept', links: [{ kind: 'page', id: 'p1', name: 'A' }, { kind: 'page', id: 'p2', name: 'B' }] }));
    await svc.pageDeleted('p1', ['gone']);
    const list = await svc.list();
    expect(list.map((j) => [j.id, j.links.map((l) => l.id)])).toEqual([['kept', ['p2']]]);
  });

  it('a screen cannot set the counts the app keeps itself, and every change reaches the screens', async () => {
    await svc.save(job({ runsToday: 99, usage: { dollars: 50, tokens: 9 } }));
    expect((await svc.list())[0]).toMatchObject({ runsToday: 0, usage: { dollars: 0, tokens: 0 }, next: 'Today at 7:00' });
    // The list is read from disk before it is sent: wait for the send, not for a number of turns.
    await vi.waitFor(() => expect(sent.at(-1)?.map((j) => j.id)).toEqual(['one']));
  });

  it('remembers when it last checked, so a time that passed while the app was closed is noticed at the next open', async () => {
    await svc.save(job());
    await svc.tick(); // 6:59: nothing due; the moment is written down
    await settle();
    const dir = path.join(root, 'automations');
    const reopened: EngineRun[] = [];
    const next = new AutomationsService({ dir: () => dir, now: () => at(14, 9, 0), broadcast: () => {}, engineFor: () => (run) => { reopened.push(run); return { done: Promise.resolve({ summary: 'ok' }), stop: () => {} }; } });
    await next.startSchedule();
    next.stop();
    expect(reopened).toHaveLength(1);
    await next.store.whenSaved();
  });

  it('a page starts one run of an automation at a time, and deleting a page cannot delete an automation of another page', async () => {
    const going = new AutomationsService({ dir: () => path.join(root, 'b'), now: () => clock, broadcast: () => {}, engineFor: () => () => ({ done: new Promise(() => {}), stop: () => {} }) });
    await going.save(job({ start: { kind: 'button', label: 'Run' }, overlap: 'both', links: [{ kind: 'page', id: 'p1', name: 'A' }] }));
    await going.save(job({ id: 'theirs', links: [{ kind: 'page', id: 'p2', name: 'B' }] }));
    expect(await going.startFromPage('p1', 'one', { kind: 'button' })).toMatchObject({ started: true });
    expect(await going.startFromPage('p1', 'one', { kind: 'button' })).toMatchObject({ started: false, why: 'running' });
    await going.pageDeleted('p1', ['one', 'theirs']);
    expect((await going.list()).map((j) => j.id)).toEqual(['theirs']);
    await going.store.whenSaved();
  });
});

// "Open conversation" on a run: read from the run's own files, never from the chat list's folders.
describe('a run’s saved conversation', () => {
  const runs = () => path.join(root, 'automations', 'runs', 'one');
  const put = (name: string, rows: unknown[]) => { mkdirSync(runs(), { recursive: true }); writeFileSync(path.join(runs(), name), rows.map((r) => `${JSON.stringify(r)}\n`).join('')); };
  const ev = (type: string, data: unknown, i: number) => ({ type, sessionId: 'r1', uuid: `u${i}`, timestamp: i, data });

  it('reads one from the app’s own models, without the still-preparing markers', async () => {
    put('r1.jsonl', [ev('user-message', { text: 'do it' }, 1), ev('assistant-thinking', { toolPreparing: { toolName: 'Bash' } }, 2), ev('assistant-text', { text: 'Done.', partId: 'a' }, 3)]);
    const page = await svc.transcript('one', 'r1');
    expect(page.ok && page.events.map((e) => e.type)).toEqual(['user-message', 'assistant-text']);
    // Filed under the preview's name, or the screen draws nothing.
    expect(page.ok && new Set(page.events.map((e) => e.sessionId))).toEqual(new Set(['preview:r1']));
  });

  it('leaves the lines written for the app off the run’s replies', async () => {
    const say = (text: string, partId: string, n: number) => ev('assistant-text', { text, partId }, n);
    put('r6.jsonl', [ev('user-message', { text: 'do it' }, 1), say('I wrote the file.\n\nSumm', 'a', 2), say('ary: Wrote it.\nTell them: no', 'a', 3), say('Summary: Nothing else.\nTell them: yes', 'b', 4), say('Checked.\nSummary: of the figures, two are wrong', 'c', 5), say('Summary: up 4%\nSummary: Told you.\nTell them: no', 'd', 6)]);
    const page = await svc.transcript('one', 'r6');
    expect(page.ok && page.events.flatMap((e) => (e.type === 'assistant-text' ? [e.data.text] : []))).toEqual(['I wrote the file.', 'Nothing else.', 'Checked.\nSummary: of the figures, two are wrong', 'Summary: up 4%']);
  });

  it('reads the copy kept from Claude Code', async () => {
    put('r2.claude.jsonl', [{ type: 'user', uuid: 'x', promptId: 'p', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'do it' } }]);
    const page = await svc.transcript('one', 'r2');
    expect(page.ok && page.events[0]?.type).toBe('user-message');
  });

  // A step the app was closed during never got a result: in a finished run it must not spin forever.
  it('names the steps of a finished run that never finished', async () => {
    put('r3.jsonl', [ev('user-message', { text: 'do it' }, 1), ev('tool-use', { toolUseId: 'cut', toolName: 'Bash', toolInput: {} }, 2), ev('tool-use', { toolUseId: 'ok', toolName: 'Bash', toolInput: {} }, 3), ev('tool-result', { toolUseId: 'ok', toolResult: 'x', isError: false }, 4)]);
    const page = await svc.transcript('one', 'r3');
    expect(page.ok && page.reconcileInterruptedToolIds).toEqual(['cut']);
  });

  it('draws the app’s carry-on note as the app’s, and stops the step it cut even while the run goes on', async () => {
    const note = 'This run was cut off when YouCoded was closed and is now continuing. Carry on from where you stopped.';
    put('r5.jsonl', [ev('user-message', { text: 'do it' }, 1), ev('tool-use', { toolUseId: 'cut', toolName: 'Bash', toolInput: {} }, 2), ev('user-message', { text: note }, 3), ev('tool-use', { toolUseId: 'now', toolName: 'Bash', toolInput: {} }, 4)]);
    await svc.save(job());
    await svc.store.updateRun('one', { id: 'r5', startedAt: 1, outcome: 'running', summary: '', tokens: 0 });
    const page = await svc.transcript('one', 'r5');
    expect(page.ok && page.events.map((e) => (e.data as { injected?: string }).injected)).toEqual([undefined, undefined, 'automation-resume', undefined]);
    expect(page.ok && page.reconcileInterruptedToolIds).toEqual(['cut']);
  });

  it('says a run still going opens when it finishes, not that its conversation was lost', async () => {
    await svc.save(job());
    await svc.store.updateRun('one', { id: 'r4', startedAt: 1, outcome: 'running', summary: '', tokens: 0 });
    expect(await svc.transcript('one', 'r4')).toEqual({ ok: false, error: 'This run is still going. Its conversation opens when it finishes.' });
    await svc.store.whenSaved();
  });

  it('says so when none was kept, and refuses a path for a name', async () => {
    expect(await svc.transcript('one', 'gone')).toEqual({ ok: false, error: 'This run’s conversation wasn’t kept.' });
    expect((await svc.transcript('one', '../../jobs')).ok).toBe(false);
  });
});
