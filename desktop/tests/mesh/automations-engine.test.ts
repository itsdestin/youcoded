// The automations engine over the real Mesh half, two devices.
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';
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
function engine(n: string, skew: () => number) {
  const jobs = new Map<string, any>();
  const unsent = new Set<string>();
  const svc = () => W.devs[n].svc;
  const mesh = { peers: () => svc().automations.peers(), records: () => svc().automations.records(), write: (i: string, f: any) => svc().automations.write(i, f), ask: (d: string, b: string) => svc().automations.ask(d, b), answerWith: (fn: any) => svc().automations.answerWith(fn) };
  const e = new MeshRuns({
    mesh, now: () => W.clock.now() + skew(), zone: 'UTC',
    store: { list: async () => [...jobs.values()], get: async (i) => jobs.get(i), save: async (j) => { jobs.set(j.id, j); }, remove: async (i) => { jobs.delete(i); } },
    start: async (id) => { runs.push(`${n} ${id}`); return { started: true, runId: 'r' }; },
    noteMissed: async () => {}, running: () => false, runs: async () => [], cannotRun: async () => null, changed: async () => {},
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
  a.jobs.set('j1', { id: 'j1', enabled: true, start: { kind: 'schedule', every: 'hour' }, late: 'run' });
  await during(a.e.saved('j1'));
  await W.until(async () => (await W.devs.B.svc.automations.records()).list.length === 1, 'B has it', 60_000);
  await during(b.e.sync());
  return { a, b };
}
const both = async (a: ReturnType<typeof engine>, b: ReturnType<typeof engine>) => { await during(Promise.all([a.e.tick(), b.e.tick()])); await W.elapse(20_000, 1_000); await during(Promise.all([a.e.tick(), b.e.tick()])); };

describe('one run, one device', () => {
  it('runs each due time once', async () => {
    const { a, b } = await set(); await W.elapse(HOUR, 60_000); await both(a, b);
    expect(runs).toHaveLength(1);
    await W.elapse(HOUR, 60_000); await both(a, b);
    expect(runs).toHaveLength(2);
  }, 300_000);
  it('two groups apart: the device cut off from the server does not run', async () => {
    const { a, b } = await set(); W.devs.B.carrier.setOnline(false); await W.elapse(HOUR, 60_000); await both(a, b);
    expect(runs).toEqual(['A j1']);
    W.devs.B.carrier.setOnline(true); await W.elapse(20_000, 1_000); await both(a, b);
    expect(runs).toEqual(['A j1']);
  }, 300_000);
  it('a device that sleeps after claiming keeps the run', async () => {
    const { a, b } = await set(); await W.elapse(HOUR, 60_000);
    const first = pickDevice((await during(W.devs.A.svc.automations.peers()))!, '') === W.devs.A.svc.status().deviceId ? 'A' : 'B';
    await both(a, b); expect(runs).toEqual([`${first} j1`]);
    await W.stop(first); const other = first === 'A' ? b : a; await during(other.e.tick()); await W.elapse(60_000, 5_000); await during(other.e.tick());
    expect(runs).toHaveLength(1);
  }, 300_000);
  it('a clock two hours ahead does not make a second run', async () => {
    const { a, b } = await set(2 * HOUR); await W.elapse(HOUR, 60_000); await both(a, b);
    expect(runs.length).toBeLessThanOrEqual(1);
  }, 300_000);
});
