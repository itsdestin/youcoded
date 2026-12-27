// The automations engine over the real Mesh half, two devices.
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
import fs from 'node:fs';
import { AutomationsService } from '../../src/main/automations/automations-service';
import path from 'node:path';
import { appAutomationMesh } from '../../src/main/mesh/automations-port';
import { tmp } from './helpers';
import { MeshRuns, pickDevice } from '../../src/main/automations/mesh-runs';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const HOUR = 3_600_000;
async function during<T>(p: Promise<T>): Promise<T> {
  let done = false; let out: T | undefined; let failed: unknown;
  void p.then((v) => { out = v; done = true; }, (e) => { failed = e; done = true; });
  await W.until(() => done, 'call', 600_000, 500);
  if (failed) throw failed;
  return out as T;
}
const runs: string[] = [];
const missed: string[] = [];
function engine(n: string, skew: () => number) {
  const jobs = new Map<string, any>();
  const unsent = new Set<string>();
  const svc = () => W.devs[n].svc;
  const mesh = { peers: () => svc().automations.peers(), records: (q?: boolean) => svc().automations.records(q), forget: (i: string) => svc().automations.forget(i), write: (i: string, f: any) => svc().automations.write(i, f), ask: (d: string, b: string) => svc().automations.ask(d, b), answerWith: (fn: any) => svc().automations.answerWith(fn), leftSet: () => svc().automations.leftSet() };
  const e = new MeshRuns({
    mesh, now: () => W.clock.now() + skew(), zone: 'UTC',
    store: { list: async () => [...jobs.values()], get: async (i) => jobs.get(i), save: async (j) => { jobs.set(j.id, j); }, remove: async (i) => { jobs.delete(i); } },
    start: async (id) => { runs.push(`${n} ${id}`); return { started: true, runId: 'r' }; },
    noteMissed: async (_i, _at, why) => { missed.push(`${n} ${why ?? ''}`); }, counts: async () => ({ runsToday: 0, dollars: 0, tokens: 0 }), question: async () => undefined, control: async () => ({ ok: false }), transcript: async () => ({ ok: false, error: 'x' }), running: () => false, runs: async () => [], cannotRun: async () => null, changed: async () => {},
    unsent: { list: async () => [...unsent], add: async (i) => { unsent.add(i); }, remove: async (i) => { unsent.delete(i); } },
  });
  return { e, jobs };
}
async function set(skewB = 0) {
  runs.length = 0;
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => W.devs.A.svc.status().rosterCount >= 3 && W.devs.B.svc.status().rosterCount >= 3, 'both', 60_000);
  const a = engine('A', () => 0); const b = engine('B', () => skewB);
  a.jobs.set('j1', hourly);
  await during(a.e.saved('j1'));
  await W.until(async () => (await W.devs.B.svc.automations.records()).list.length === 1, 'B has it', 60_000);
  await during(b.e.sync());
  return { a, b };
}
// just past the next full hour, so nothing else comes due before the test ends
const nextHour = () => W.elapse(HOUR - (W.clock.now() % HOUR) + 60_000, 60_000);
const both = async (a: ReturnType<typeof engine>, b: ReturnType<typeof engine>) => { await during(Promise.all([a.e.tick(), b.e.tick()])); await W.elapse(20_000, 1_000); await during(Promise.all([a.e.tick(), b.e.tick()])); };

const hourly: any = { id: 'j1', name: 'J', instruction: 'x', links: [], start: { kind: 'schedule', every: 'hour' }, model: 'm', subscription: true, tools: [], whenAsk: 'skip', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new', unlisted: { sites: 'never', commands: 'never' }, notify: { needs: false, news: false, fails: false }, enabled: true };

describe('one run, one device', () => {
  it('runs each due time once', async () => {
    const { a, b } = await set(); await nextHour(); await both(a, b);
    expect(runs).toHaveLength(1);
    await nextHour(); await both(a, b);
    expect(runs).toHaveLength(2);
  }, 300_000);
  it('two groups apart: the device cut off from the server does not run', async () => {
    const { a, b } = await set(); W.devs.B.carrier.setOnline(false); await nextHour(); await both(a, b);
    expect(runs).toEqual(['A j1']);
    W.devs.B.carrier.setOnline(true); await W.elapse(20_000, 1_000); await both(a, b);
    expect(runs).toEqual(['A j1']);
  }, 300_000);
  it('a device that sleeps after claiming keeps the run', async () => {
    const { a, b } = await set(); await nextHour();
    const first = pickDevice((await during(W.devs.A.svc.automations.peers()))!, '') === W.devs.A.svc.status().deviceId ? 'A' : 'B';
    await both(a, b); expect(runs).toEqual([`${first} j1`]);
    await W.stop(first); const other = first === 'A' ? b : a; await during(other.e.tick()); await W.elapse(60_000, 5_000); await during(other.e.tick());
    expect(runs).toHaveLength(1);
  }, 300_000);
  it('a clock two hours ahead does not make a second run', async () => {
    const { a, b } = await set(2 * HOUR); await nextHour(); await both(a, b);
    expect(runs.length).toBeLessThanOrEqual(1);
  }, 300_000);
});

describe('never twice, never silently', () => {
  it('after "Remove B", the removed copy is switched off with its reason and the other stays on', async () => {
    const { a, b } = await set();
    await during(W.devs.A.svc.removeDevice(W.devs.B.svc.status().deviceId));
    await W.elapse(60_000, 1_000);
    const own = [await during(a.e.tick()), await during(b.e.tick())];   // false = the engine runs its own schedule
    expect({ own, a: a.jobs.get('j1')?.enabled, b: b.jobs.get('j1')?.enabled }).toEqual({ own: [false, false], a: true, b: false });
    expect(b.jobs.get('j1')?.offHere).toBe('Turned off here because your other devices still run it.');
    expect(missed).toEqual([]); // a state of the automation, not a run
  }, 600_000);
  it('the device that is not picked has a clock 10 minutes slow: the run happens or says why', async () => {
    const skew = { A: 0, B: 0 };
    runs.length = 0; missed.length = 0;
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => W.devs.A.svc.status().rosterCount >= 3 && W.devs.B.svc.status().rosterCount >= 3, 'both', 60_000);
    const a = engine('A', () => skew.A); const b = engine('B', () => skew.B);
    a.jobs.set('j1', hourly);
    await during(a.e.saved('j1'));
    await W.until(async () => (await W.devs.B.svc.automations.records()).list.length === 1, 'B has it', 60_000);
    await during(b.e.sync());
    const first = pickDevice((await during(W.devs.A.svc.automations.peers()))!, '') === W.devs.A.svc.status().deviceId ? 'A' : 'B';
    skew[first === 'A' ? 'B' : 'A'] = -10 * 60_000;
    // both hear the server's time
    for (const n of ['A', 'B']) (W.devs[n].svc.deviceOwner as { serverTime: () => number }).serverTime = () => W.clock.now();
    // tick just after each hour, as the app does
    for (let h = 0; h < 3; h++) { await W.elapse(HOUR - (W.clock.now() % HOUR) + 60_000, 60_000); await both(a, b); }
    expect(runs).toEqual([`${first} j1`, `${first} j1`, `${first} j1`]);
  }, 600_000);
});

describe('the Mesh switched off on a device that was in a set', () => {
  it('says once that it left; a device that never was in one does not', async () => {
    const userData = tmp('auto-off-');
    const mesh = appAutomationMesh(() => null, Promise.resolve({ userData, packaged: true }));
    expect(await mesh.leftSet()).toBe(false);
    fs.mkdirSync(path.join(userData, 'mesh'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'mesh', 'in-a-set'), 'abc');
    expect([await mesh.leftSet(), await mesh.leftSet()]).toEqual(['off', false]);
  });
});

describe('one automation seen from two devices', () => {
  const service = (n: string, engine: (run: any) => any, dir = tmp(`auto-${n}-`)) => new AutomationsService({
    dir: () => dir, now: () => W.clock.now(), broadcast: () => {}, engineFor: () => engine,
    mesh: { peers: () => W.devs[n].svc.automations.peers(), records: (q?: boolean) => W.devs[n].svc.automations.records(q), forget: (i: string) => W.devs[n].svc.automations.forget(i), write: (i: string, f: any) => W.devs[n].svc.automations.write(i, f), ask: (d: string, b: string) => W.devs[n].svc.automations.ask(d, b), answerWith: (fn: any) => W.devs[n].svc.automations.answerWith(fn), leftSet: () => W.devs[n].svc.automations.leftSet() },
  });
  const job: any = { id: 'j2', name: 'J', instruction: 'x', links: [], start: { kind: 'button', label: 'Go' }, model: 'm', subscription: false, limit: 1, maxRunsPerDay: 5, tools: [], whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'both', unlisted: { sites: 'never', commands: 'never' }, notify: { needs: false, news: false, fails: false }, enabled: true, usage: { dollars: 0, tokens: 0 } };
  it('a waiting run is answered and stopped from the other device, and the limits count both', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => W.devs.A.svc.status().rosterCount >= 3 && W.devs.B.svc.status().rosterCount >= 3, 'both', 60_000);
    const answers: boolean[] = []; let stopped = false;
    const a = service('A', (run) => ({ done: (async () => { await run.spent(1, 10); answers.push((await run.ask({ action: 'Send it' })).allow); await new Promise(() => {}); return { summary: 'ok' }; })(), stop: () => { stopped = true; } }));
    const b = service('B', () => ({ done: new Promise(() => {}), stop: () => {} }));
    const seen = async () => (await during(b.list())).find((j) => j.id === 'j2');
    await during(a.save(job));
    await during(a.runner.start('j2', 'manual'));
    // (a monthly limit of 1 is reached by the first cost, which stops that run)
    answers.length = 0;
    await during(a.save({ ...job, limit: 3 }));
    await W.elapse(60_000, 5_000);
    await during(a.runner.start('j2', 'manual'));
    await W.until(async () => (await W.devs.B.svc.automations.records()).list.some((r) => String(r.fields.runs).includes('Send it')), 'B hears the question', 60_000);
    await during(b.tick());
    const there = await seen();
    expect([there?.waiting?.action, there?.going, there?.usage.dollars, there?.runsToday]).toEqual(['Send it', true, 2, 2]);
    expect([there?.lastRun?.outcome, there?.lastRun?.where]).toEqual(['waiting', { ranOn: expect.any(String) }]);
    // a yes naming another question does nothing
    await expect(during(b.answer('j2', true, undefined, false, 'another'))).rejects.toThrow();
    expect(answers).toEqual([]);
    // the result and the conversation of a run done there
    expect((await during(b.transcript('j2', there!.waiting!.runId))).ok).toBe(false);
    await during(b.answer('j2', true, undefined, false, there!.waiting!.question));
    await W.elapse(1_000, 500);
    expect(answers).toEqual([true]);
    await during(b.stopRuns('j2'));
    expect(stopped).toBe(true);
    // neither limit starts over on the other device: two runs and two dollars are used up
    for (const over of [{ limit: 3, maxRunsPerDay: 2 }, { limit: 2, maxRunsPerDay: 9 }]) {
      await during(b.save({ ...job, ...over }));
      expect(await during(b.runner.start('j2', 'manual'))).toMatchObject({ why: over.limit === 2 ? 'money' : 'limit' });
    }
    b.stop(); a.stop();
  }, 600_000);
});

describe('the Mesh switched on again', () => {
  it('a copy that was switched off runs as the shared one does', async () => {
    const { a, b } = await set();
    b.jobs.set('j1', { ...b.jobs.get('j1'), enabled: false });
    await during(b.e.sync());
    expect([a.jobs.get('j1')?.enabled, b.jobs.get('j1')?.enabled]).toEqual([true, true]);
    await nextHour(); await both(a, b);
    expect(runs).toHaveLength(1);
  }, 600_000);
});

describe('what a run said, on the other device', () => {
  it('reads the conversation from the device that ran it', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => W.devs.A.svc.status().rosterCount >= 3 && W.devs.B.svc.status().rosterCount >= 3, 'both', 60_000);
    const said = 'Two  spaces,\na new line, and ' + 'x'.repeat(3000);
    const dirA = tmp('auto-A-'); 
    const mk = (n: string, dir: string, engine: any) => new AutomationsService({ dir: () => dir, now: () => W.clock.now(), broadcast: () => {}, engineFor: () => engine,
      mesh: { peers: () => W.devs[n].svc.automations.peers(), records: (q?: boolean) => W.devs[n].svc.automations.records(q), forget: (i: string) => W.devs[n].svc.automations.forget(i), write: (i: string, f: any) => W.devs[n].svc.automations.write(i, f), ask: (d: string, b: string) => W.devs[n].svc.automations.ask(d, b), answerWith: (fn: any) => W.devs[n].svc.automations.answerWith(fn), leftSet: () => W.devs[n].svc.automations.leftSet() } });
    const a = mk('A', dirA, (run: any) => ({ done: (async () => { await run.spent(0, 7); fs.mkdirSync(path.dirname(a.transcriptFor('j3', run.runId)), { recursive: true }); fs.writeFileSync(a.transcriptFor('j3', run.runId), JSON.stringify({ type: 'user-message', sessionId: run.runId, uuid: 'u1', timestamp: 1, data: { text: 'do it' } }) + '\n'); return { summary: said }; })(), stop: () => {} }));
    const b = mk('B', tmp('auto-B-'), () => ({ done: new Promise(() => {}), stop: () => {} }));
    const job: any = { id: 'j3', name: 'J', instruction: 'x', links: [], start: { kind: 'button', label: 'Go' }, model: 'm', subscription: true, tools: [], whenAsk: 'wait', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'both', unlisted: { sites: 'never', commands: 'never' }, notify: { needs: false, news: false, fails: false }, enabled: true, usage: { dollars: 0, tokens: 0 } };
    await during(a.save(job));
    await during(a.runner.start('j3', 'manual'));
    await W.elapse(5_000, 500);
    await during(a.tick());
    await W.until(async () => (await W.devs.B.svc.automations.records()).list.some((r) => String(r.fields.runs).includes('"k":7')), 'B has the run', 60_000);
    const [row] = await during(b.runs('j3'));
    expect([row.summary.startsWith('Two  spaces,\na new line, and x'), row.summary.endsWith('…'), row.summary.length < 2100, row.tokens, row.where]).toEqual([true, true, true, 7, { ranOn: 'A' }]);
    const there = await during(b.transcript('j3', row.id));
    const here = await during(a.transcript('j3', row.id));
    expect(there.ok).toBe(true);
    expect(there).toEqual(here);
    W.devs.A.carrier.setOnline(false);
    expect(await during(b.transcript('j3', row.id))).toEqual({ ok: false, error: 'Couldn’t reach A.' });
    a.stop(); b.stop();
  }, 600_000);
});
