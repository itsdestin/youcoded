import { readUsed, writeUsed } from '../src/main/automations/mesh-history';
// Automations on several devices (main/automations/mesh-runs.ts): no due time ever runs twice.
// A made-up world of devices, a relay and clocks, shaken at random: devices drop and come back, restart, are cut into two
// groups, have wrong clocks, and lose messages and receipts, also in the middle of a claim.
import { describe, expect, it, vi } from 'vitest';
import { MeshRuns, pickDevice, type AutomationMesh, type MeshAnswer } from '../src/main/automations/mesh-runs';
import { nextDue } from '../src/main/automations/schedule';
import type { StoredAutomation } from '../src/main/automations/automation-store';

type Fields = Record<string, string | boolean>;
const HOUR = 3600_000;
const START = Date.UTC(2027, 0, 4);

const job = (over: Partial<StoredAutomation> = {}): StoredAutomation => ({
  id: 'j1', name: 'Job', instruction: 'x', links: [], start: { kind: 'schedule', every: 'hour', hours: 1 }, model: 'm', subscription: true, tools: [],
  whenAsk: 'skip', waitHours: null, noAnswer: 'skip', late: 'run', overlap: 'skip-new', enabled: true, maxRunsPerDay: null, limit: null, unlisted: { sites: 'never', commands: 'never' }, notify: { needs: true, news: true, fails: true }, ...over,
} as StoredAutomation);

// Every claim ever written is kept, as the Mesh keeps every entry.
function merge(into: Fields, f: Fields): void {
  for (const [k, v] of Object.entries(f)) {
    if (k !== 'claimed') into[k] = v;
    else into[k] = [...new Set([...String(into[k] ?? '').split(' '), ...String(v).split(' ')])].filter(Boolean).join(' ');
  }
}
/** What a device reads: the largest claim not further ahead than its own clock allows (the Mesh's rule). */
const seen = (f: Fields, clock: number): Fields => ({ ...f, claimed: String(Math.max(0, ...String(f.claimed ?? '').split(' ').filter(Boolean).map(Number).filter((c) => c <= clock + 5 * 60_000))) });

interface Opts { seed: number; devices: number; cloudCaching: boolean; superHost: boolean; skew?: boolean; yearAhead?: boolean; noServer?: boolean; chaos: number; steps: number }

function world(o: Opts) {
  let n = o.seed * 2654435761 % 2147483647 || 1;
  const rnd = (): number => (n = (n * 48271) % 2147483647) / 2147483647;
  const chance = (p: number): boolean => rnd() < p;
  let now = START;
  const relay: Fields = {};
  const def = JSON.stringify({ job: job(), zone: 'UTC', since: START });
  merge(relay, { def, on: true });
  const runs = new Map<number, string[]>();
  const devices = Array.from({ length: o.devices }, (_, i) => ({
    id: `d${i}`, up: true, group: 0, link: 1, skew: o.yearAhead && i === o.seed % o.devices ? 365 * 24 * HOUR : o.skew ? Math.round((rnd() - 0.5) * 6 * HOUR) : 0,
    local: { def, on: true } as Fields, engine: null as unknown as MeshRuns, onAsk: null as unknown as (from: string, body: string) => Promise<MeshAnswer>,
  }));
  type Dev = (typeof devices)[number];
  // Time passes, and things happen, between any two steps of a claim.
  const pause = async (): Promise<void> => {
    const ticks = Math.floor(rnd() * 4);
    for (let i = 0; i < ticks; i++) await Promise.resolve();
    if (chance(o.chaos / 10)) disturb();
  };
  const drop = (d: Dev): void => { d.up = false; };
  const back = (d: Dev): void => { if (!d.up) { d.up = true; d.link++; } };
  const disturb = (): void => {
    const d = devices[Math.floor(rnd() * devices.length)];
    const what = rnd();
    if (what < 0.3) drop(d);
    else if (what < 0.75) back(d);
    else if (what < 0.8) start(d); // the app restarts
    else if (what < 0.9) { d.group = chance(0.5) ? 1 : 0; d.link++; }
    else for (const e of devices) { if (e !== d && reaches(e, d)) merge(d.local, e.local); } // the devices catch each other up
  };
  const reaches = (a: Dev, b: Dev): boolean => a.up && b.up && a.group === b.group;
  const atRelay = (d: Dev): boolean => d.up && d.group === 0;

  const clockOf = (d: Dev): number => (o.noServer ? now + d.skew : now);
  const port = (d: Dev): AutomationMesh => ({
    now: () => clockOf(d),
    peers: async () => {
      await pause();
      return {
        self: d.id, devices: devices.map((e, i) => ({ id: e.id, name: e.id, phone: i === o.devices - 1 && o.devices > 2 })), superHost: o.superHost ? 'd0' : null,
        online: devices.filter((e) => e !== d && reaches(d, e)).map((e) => e.id), cloudCaching: o.cloudCaching, link: atRelay(d) ? d.link : null,
      };
    },
    records: async () => {
      await pause();
      const read = o.cloudCaching && atRelay(d) && !chance(o.chaos / 3);
      if (read) merge(d.local, relay);
      return { caughtUp: read, list: [{ id: 'j1', fields: seen(d.local, clockOf(d)) }] };
    },
    write: async (_id, f) => {
      merge(d.local, f);
      await pause();
      if (!o.cloudCaching || !atRelay(d)) return false;
      if (chance(o.chaos / 3)) return false;
      merge(relay, f);
      await pause();
      return !chance(o.chaos / 3); // stored, but the receipt is lost
    },
    ask: async (to, body) => {
      await pause();
      const e = devices.find((x) => x.id === to)!;
      if (!reaches(d, e) || chance(o.chaos / 2)) return null;
      const a = await e.onAsk(d.id, body);
      await pause();
      return reaches(d, e) && !chance(o.chaos / 2) ? a : null;
    },
    answerWith: (fn) => { d.onAsk = fn; },
    leftSet: async () => false, forget: async () => {},
  });

  const start = (d: Dev): void => {
    d.engine = new MeshRuns({
      counts: async () => ({ runsToday: 0, dollars: 0, tokens: 0 }), question: async () => undefined, control: async () => ({ ok: false }), transcript: async () => ({ ok: false, error: 'x' }),
      mesh: port(d), zone: 'UTC',
      store: { list: async () => [job()], get: async () => job(), save: async () => {}, remove: async () => {} },
      start: async () => {
        const slot = Number(seen(d.local, clockOf(d)).claimed);
        runs.set(slot, [...(runs.get(slot) ?? []), d.id]);
        return { started: true, runId: 'r' };
      },
      noteMissed: async () => {}, running: () => false, runs: async () => [], cannotRun: async () => null, changed: async () => {},
      unsent: { list: async () => [], add: async () => {}, remove: async () => {} },
    });
  };
  devices.forEach(start);

  return {
    runs,
    async run() {
      for (let step = 0; step < o.steps; step++) {
        now += 30_000 + Math.floor(rnd() * 8 * 60_000);
        if (chance(o.chaos * 3)) disturb();
        if (chance(o.chaos)) devices.forEach(back);
        if (chance(o.chaos)) devices.forEach((d) => { d.group = 0; });
        await Promise.all(devices.filter((d) => d.up).map((d) => d.engine.tick()));
      }
      const slots = Math.floor((now - START) / HOUR);
      // A wrong clock can run a time that has not come yet; only times that have come are counted as run.
      return { slots, ran: [...runs.keys()].filter((t) => t <= now).length, twice: [...runs].filter(([, who]) => who.length > 1) };
    },
  };
}

describe('automations on several devices', () => {
  it('when every device is on and nothing goes wrong, every due time runs exactly once, on the super-host', async () => {
    const w = world({ seed: 1, devices: 3, cloudCaching: true, superHost: true, chaos: 0, steps: 200 });
    const r = await w.run();
    expect(r.twice).toEqual([]);
    expect(r.ran).toBeGreaterThanOrEqual(r.slots - 1);
    expect(new Set([...w.runs.values()].flat())).toEqual(new Set(['d0']));
  });

  it.each([
    ['cloud caching on', { cloudCaching: true, superHost: false }],
    ['cloud caching on, with a super-host', { cloudCaching: true, superHost: true }],
    ['cloud caching off', { cloudCaching: false, superHost: false }],
    ['cloud caching off, with a super-host', { cloudCaching: false, superHost: true }],
    ['clocks up to three hours wrong', { cloudCaching: true, superHost: false, skew: true }],
    ['clocks wrong and cloud caching off', { cloudCaching: false, superHost: false, skew: true }],
    ['clocks wrong, cloud caching off, no server time', { cloudCaching: false, superHost: false, skew: true, noServer: true }],
    ['one clock a year ahead', { cloudCaching: true, superHost: false, yearAhead: true }],
    ['one clock a year ahead, cloud caching off', { cloudCaching: false, superHost: true, yearAhead: true }],
    ['one clock a year ahead, no server time', { cloudCaching: false, superHost: true, yearAhead: true, noServer: true }],
  ])('%s: no due time runs twice, whatever happens', async (name, kind) => {
    let slots = 0, ran = 0;
    // SIM_SEEDS raises the number of worlds for a long check.
    for (let seed = 1; seed <= Number(process.env.SIM_SEEDS ?? 30); seed++) {
      const r = await world({ seed, devices: 2 + (seed % 3), chaos: [0.02, 0.08, 0.2][seed % 3], steps: 150, ...kind }).run();
      expect(r.twice, `seed ${seed}`).toEqual([]);
      slots += r.slots; ran += r.ran;
    }
    // Missing is allowed, running twice is not; still, most due times must run.
    process.stdout.write(`COUNT ${name}: ${ran} of ${slots} due times ran, ${slots - ran} missed\n`);
    expect(ran).toBeGreaterThan(slots / 4);
  }, 120_000);

  it('the pick is the super-host, then the last to run it, then computers before phones, by id', () => {
    const set = { self: 'b', superHost: 'z', cloudCaching: true, link: 1, online: ['a', 'c', 'z'], devices: [{ id: 'a', name: 'a', phone: true }, { id: 'b', name: 'b', phone: false }, { id: 'c', name: 'c', phone: false }, { id: 'z', name: 'z', phone: false }] };
    expect(pickDevice(set, 'c')).toBe('z');
    expect(pickDevice(set, 'c', ['z'])).toBe('c');
    expect(pickDevice(set, '', ['z'])).toBe('b');
    expect(pickDevice(set, '', ['z', 'b', 'c'])).toBe('a');
  });

  it('one time is the same instant on devices in different places', () => {
    vi.useRealTimers();
    const at = nextDue({ kind: 'schedule', every: 'day', at: '09:00' }, START, 'America/Phoenix');
    expect(at).toBe(Date.UTC(2027, 0, 4, 16, 0));
  });
});

describe('what a wrong clock or a blocked Mesh must not do', () => {
  const rig = (over: { def?: Fields; blocked?: boolean; job?: StoredAutomation; drops?: boolean }) => {
    const state = { blocked: over.blocked ?? false, job: over.job ?? job(), ran: 0, link: 1, ask: null as unknown as (from: string, body: string) => Promise<MeshAnswer> };
    const record: Fields = over.def ?? {};
    const unsent = new Set<string>();
    let now = START + 3 * HOUR + 1000;
    const engine = new MeshRuns({
      counts: async () => ({ runsToday: 0, dollars: 0, tokens: 0 }), question: async () => undefined, control: async () => ({ ok: false }), transcript: async () => ({ ok: false, error: 'x' }),
      zone: 'UTC',
      mesh: {
        now: () => now,
        peers: async () => ({ self: 'a', devices: state.blocked ? [] : [{ id: 'a', name: 'a', phone: false }, { id: 'b', name: 'b', phone: false }], superHost: null, online: [], cloudCaching: true, link: state.blocked ? null : state.link }),
        records: async () => ({ caughtUp: !state.blocked, list: record.def ? [{ id: 'j1', fields: { ...record } }] : [] }),
        write: async (_id, f) => { if (!state.blocked) Object.assign(record, f); if (over.drops) state.link++; return !state.blocked; },
        ask: async () => null, answerWith: (fn) => { state.ask = fn; }, leftSet: async () => false, forget: async () => {},
      },
      store: { list: async () => [state.job], get: async () => state.job, save: async (j) => { state.job = j; }, remove: async () => {} },
      start: async () => { state.ran++; return { started: true, runId: 'r' }; },
      noteMissed: async () => {}, running: () => false, runs: async () => [], cannotRun: async () => null, changed: async () => {},
      unsent: { list: async () => [...unsent], add: async (id) => { unsent.add(id); }, remove: async (id) => { unsent.delete(id); } },
    });
    return { state, record, engine, pass: (ms: number) => { now += ms; } };
  };

  it('a claim stored on a connection that dropped in between starts nothing', async () => {
    const t = rig({ def: { def: JSON.stringify({ job: job(), zone: 'UTC', since: START }), on: true }, drops: true });
    await t.engine.tick();
    expect(t.state.ran).toBe(0);
  });

  it('two devices asking for one time at the same moment get one yes', async () => {
    const t = rig({ def: { def: JSON.stringify({ job: job(), zone: 'UTC', since: START }), on: true } });
    const q = JSON.stringify({ t: 'run', id: 'j1', slot: START + HOUR });
    const answers = await Promise.all([t.state.ask('b', q), t.state.ask('c', q)]);
    expect(answers.map((a) => a.ok)).toEqual([true, false]);
  });

  it('a "count from" a year ahead does not stop the automation', async () => {
    const t = rig({ def: { def: JSON.stringify({ job: job(), zone: 'UTC', since: START + 365 * 24 * HOUR }), on: true } });
    await t.engine.tick();
    expect(t.state.ran).toBe(1);
  });

  it('a changed time counts in the zone of the device it was changed on; any other change keeps the zone', async () => {
    const daily = job({ start: { kind: 'schedule', every: 'day', at: '7:00' } });
    const t = rig({ def: { def: JSON.stringify({ job: daily, zone: 'Asia/Tokyo', since: START }), on: true }, job: { ...daily, instruction: 'new words' } });
    await t.engine.saved('j1');
    expect(JSON.parse(String(t.record.def)).zone).toBe('Asia/Tokyo');
    t.state.job = { ...daily, start: { kind: 'schedule', every: 'day', at: '8:00' } };
    await t.engine.saved('j1');
    expect(JSON.parse(String(t.record.def)).zone).toBe('UTC');
  });

  it('an edit made while the Mesh cannot take it is not overwritten by the older shared copy', async () => {
    const t = rig({ def: { def: JSON.stringify({ job: job(), zone: 'UTC', since: START }), on: true }, blocked: true });
    t.state.job = job({ instruction: 'the new words' });
    await t.engine.saved('j1');
    await t.engine.tick();
    t.state.blocked = false;
    await t.engine.tick();
    expect(t.state.job.instruction).toBe('the new words');
    expect(JSON.parse(String(t.record.def)).job.instruction).toBe('the new words');
  });
});

describe('the last runs, on every device', () => {
  // Two devices and one shared record. `up` is what each can reach.
  function pair() {
    const record: Fields = {};
    const up = { a: true, b: true };
    let now = START;
    const make = (self: 'a' | 'b') => {
      const local = new Map<string, StoredAutomation>();
      const runs: any[] = [];
      const unsent = new Set<string>();
      const other = self === 'a' ? 'b' : 'a';
      let answers = true;
      const engine = new MeshRuns({
      counts: async () => ({ runsToday: 0, dollars: 0, tokens: 0 }), question: async () => undefined, control: async () => ({ ok: false }), transcript: async () => ({ ok: false, error: 'x' }),
        mesh: {
          now: () => now,
          peers: async () => ({ self, devices: [{ id: 'a', name: 'Desktop', phone: false }, { id: 'b', name: 'Laptop', phone: false }], superHost: 'a', online: up.a && up.b ? [other] : [], cloudCaching: true, link: up[self] ? 1 : null }),
          records: async () => ({ caughtUp: up[self], list: record.def ? [{ id: 'j1', fields: { ...record } }] : [] }),
          write: async (_id, f) => { if (!up[self]) return false; Object.assign(record, f); return true; },
          ask: async () => (answers ? { ok: true } : null),
          answerWith: () => {},
          leftSet: async () => false, forget: async () => {},
        },
        zone: 'UTC',
        store: { list: async () => [...local.values()], get: async (id) => local.get(id), save: async (j) => { local.set(j.id, j); }, remove: async (id) => { local.delete(id); } },
        start: async () => ({ started: true, runId: 'r' }), running: () => false, cannotRun: async () => null, changed: async () => {},
        noteMissed: async (_id, at, why) => { runs.unshift({ id: `m${at}`, startedAt: at, outcome: 'missed', summary: why, tokens: 0 }); },
        runs: async () => runs, unsent: { list: async () => [...unsent], add: async (id) => { unsent.add(id); }, remove: async (id) => { unsent.delete(id); } },
      });
      return { engine, local, runs, silent: () => { answers = false; }, heard: () => { answers = true; } };
    };
    const a = make('a'); const b = make('b');
    return { record, up, a, b, later: (ms: number) => { now += ms; } };
  }
  const run = (id: string, outcome: string, summary: string) => ({ id, startedAt: START - HOUR, outcome, summary, tokens: 9 });

  it('an entry this build would not make itself is left out, and the others still arrive', async () => {
    const good = JSON.stringify({ job: job({ id: 'ok' }), zone: 'UTC', since: 0 });
    const bad: [string, string][] = [
      ['a/b', JSON.stringify({ job: job({ id: 'a/b' }), zone: 'UTC', since: 0 })],
      ['odd', JSON.stringify({ job: { ...job({ id: 'odd' }), tools: [{ id: 't', label: 'l', source: 's', mode: 'sometimes' }] }, zone: 'UTC', since: 0 })],
      ['zone', JSON.stringify({ job: job({ id: 'zone' }), zone: 'Nowhere/Here', since: 0 })],
    ];
    const saved: string[] = [];
    const engine = new MeshRuns({
      mesh: { now: () => START, peers: async () => ({ self: 'a', devices: [{ id: 'a', name: 'A', phone: false }, { id: 'b', name: 'B', phone: false }], superHost: null, online: [], cloudCaching: true, link: 1 }),
        records: async () => ({ caughtUp: true, list: [...bad.map(([id, d]) => ({ id, fields: { def: d } })), { id: 'ok', fields: { def: good } }] }), write: async () => true, ask: async () => null, answerWith: () => {}, leftSet: async () => false, forget: async () => {} },
      store: { list: async () => [], get: async () => undefined, save: async (j) => { saved.push(j.id); }, remove: async () => {} }, zone: 'UTC',
      runs: async () => [], counts: async () => ({ runsToday: 0, dollars: 0, tokens: 0 }), question: async () => undefined, control: async () => ({ ok: true }), transcript: async () => ({ ok: false, error: 'x' }), changed: async () => {},
      start: async () => ({ started: true, runId: 'r' }), noteMissed: async () => {}, running: () => false, cannotRun: async () => null,
      unsent: { list: async () => [], add: async () => {}, remove: async () => {} },
    });
    await engine.sync();
    expect(saved).toEqual(['ok']);
  });

  it('a conversation said to come in very many pieces is given up', async () => {
    const rec = { def, runs: JSON.stringify([{ id: 'r1', at: 1, by: 'b', outcome: 'done' }]) };
    const engine = usedBy(rec, 'a', { runsToday: 0, dollars: 0, tokens: 0 });
    let asked = 0;
    (engine as any).d.mesh.ask = async () => { asked++; return { ok: true, data: 'x', parts: 1e9 }; };
    expect(await engine.farTranscript('j1', 'r1')).toEqual({ ok: false, error: 'Too long to show here.' });
    expect(asked).toBe(1);
  });

  it('a run made on one device is listed on the other, with its result', async () => {
    const w = pair();
    w.a.local.set('j1', job({ start: { kind: 'button', label: 'Run' } }));
    w.a.runs.push(run('r1', 'news', 'Your balance is 12'));
    await w.a.engine.tick(); await w.b.engine.tick();
    expect(String(w.record.runs)).not.toContain('balance');
    expect(await w.b.engine.history('j1', [])).toMatchObject([{ id: 'r1', outcome: 'news', summary: 'Your balance is 12', where: { ranOn: 'Desktop' } }]);
  });
  it('a run still going on a device that is off says it is waiting for it', async () => {
    const w = pair();
    w.a.local.set('j1', job({ start: { kind: 'button', label: 'Run' } }));
    w.a.runs.push(run('r1', 'running', ''));
    await w.a.engine.tick(); await w.b.engine.tick();
    w.up.a = false;
    expect((await w.b.engine.history('j1', []))[0].where).toEqual({ waitingFor: 'Desktop' });
  });
  it('a time the others could not be reached for is shown at once, and written down when it passes', async () => {
    const w = pair();
    w.a.local.set('j1', job());
    await w.a.engine.tick();
    w.a.silent(); w.later(HOUR);
    await w.a.engine.tick();
    expect((await w.a.engine.history('j1', []))[0]).toMatchObject({ outcome: 'missed', where: 'unreached' });
    w.a.heard(); w.later(HOUR);
    await w.a.engine.tick(); await w.b.engine.tick();
    expect((await w.b.engine.history('j1', [])).filter((r) => r.outcome === 'missed')).toMatchObject([{ summary: 'Didn’t run: your other devices were out of reach' }]);
  });
  it('deleted while the other was off: it goes there too, and an edit made there does not bring it back', async () => {
    const w = pair();
    w.a.local.set('j1', job());
    await w.a.engine.tick(); await w.b.engine.tick();
    w.up.b = false;
    w.a.local.delete('j1'); await w.a.engine.saved('j1');
    w.b.local.set('j1', job({ name: 'Edited apart' })); await w.b.engine.saved('j1');
    w.up.b = true;
    await w.b.engine.sync();
    expect(w.b.local.has('j1')).toBe(false);
    expect(w.record.deleted).toBe(true);
  });
});

const LATER = Date.UTC(2027, 0, 15, 12);
const def = JSON.stringify({ job: job(), zone: 'UTC', since: 0 });
function usedBy(record: Record<string, any>, self: string, mine: { runsToday: number; dollars: number; tokens: number }) {
  return new MeshRuns({
    mesh: { now: () => LATER, peers: async () => ({ self, devices: [{ id: 'a', name: 'A', phone: false }, { id: 'b', name: 'B', phone: false }], superHost: null, online: [], cloudCaching: true, link: 1 }),
      records: async () => ({ caughtUp: true, list: [{ id: 'j1', fields: record }] }), write: async (_i, f) => { Object.assign(record, f); return true; }, ask: async () => null, answerWith: () => {}, leftSet: async () => false, forget: async () => {} },
    store: { list: async () => [], get: async () => undefined, save: async () => {}, remove: async () => {} }, zone: 'UTC',
    runs: async () => [], counts: async () => mine, question: async () => undefined, control: async () => ({ ok: true }), transcript: async () => ({ ok: false, error: 'x' }), changed: async () => {},
    start: async () => ({ started: true, runId: 'r' }), noteMissed: async () => {}, running: () => false, cannotRun: async () => null,
    unsent: { list: async () => [], add: async () => {}, remove: async () => {} },
  });
}
const day = '2027-01-15';
describe('what each device has used', () => {
  it('a restored older usage file does not give money back', async () => {
    const rec = { def, used: writeUsed({ a: { day, runsToday: 5, dollars: 9, tokens: 1 } }) };
    await usedBy(rec, 'a', { runsToday: 0, dollars: 1, tokens: 0 }).note('j1');
    expect(readUsed(rec.used, LATER).a.dollars).toBe(9);
  });
  it('a clock that was once a year ahead does not hide that device\'s later spending', async () => {
    const rec = { def, used: writeUsed({ b: { day: '2028-01-15', runsToday: 1, dollars: 1, tokens: 0 } }) };
    await usedBy(rec, 'b', { runsToday: 1, dollars: 9, tokens: 0 }).note('j1');
    expect((await usedBy(rec, 'a', { runsToday: 0, dollars: 0, tokens: 0 }).total('j1', { runsToday: 0, dollars: 0, tokens: 0 })).dollars).toBe(9);
  });
  it('after one device\'s clock is put right, the two stop rewriting each other', async () => {
    const rec: any = { def, used: writeUsed({ b: { day: '2028-01-15', runsToday: 1, dollars: 1, tokens: 0 } }) };
    const a = usedBy(rec, 'a', { runsToday: 1, dollars: 1, tokens: 0 }); const b = usedBy(rec, 'b', { runsToday: 1, dollars: 9, tokens: 0 });
    await a.note('j1');
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) { await b.note('j1'); seen.push(readUsed(rec.used, LATER).b.day); await a.note('j1'); seen.push(readUsed(rec.used, LATER).b.day); }
    expect(new Set(seen).size).toBe(1);
    expect((await a.total('j1', { runsToday: 0, dollars: 0, tokens: 0 })).dollars).toBe(10);
  });
});
