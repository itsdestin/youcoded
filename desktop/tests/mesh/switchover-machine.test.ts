// The switch as a state machine: transitions, the "never both" invariant for every phase, a kill at every step, rollback, and a random-order property test.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { actionsFor, flagsFor, initialState, step, type Action, type Phase, type SwitchEvent, type SwitchState } from '../../src/main/mesh/switchover/machine';
import { FileSwitchStorage, SwitchDriver, type Outcome, type SwitchEffects, type SwitchStorage } from '../../src/main/mesh/switchover/driver';
import { rng } from '../../src/main/mesh/store/testkit';
import { tmp } from './helpers';

const PHASES: Phase[] = ['old', 'finishing-old', 'old-stopped', 'importing', 'mesh', 'rolling-back', 'rolled-back'];
const EVENTS: SwitchEvent[] = [{ type: 'update-arrived' }, { type: 'last-sync-ok' }, { type: 'last-sync-failed', reason: 'push-refused' }, { type: 'old-off-confirmed' }, { type: 'import-done' }, { type: 'import-failed', reason: 'unreadable chat' }, { type: 'rollback' }, { type: 'export-done' }, { type: 'export-failed', reason: 'disk full' }, { type: 'rearm' }];
const at = (phase: Phase): SwitchState => ({ ...initialState(), phase });

describe('the machine itself', () => {
  it('no phase lets both syncs run; old and rolled-back are the same behaviour', () => {
    for (const p of PHASES) { const f = flagsFor(p); expect(f.oldTwoWay && f.mesh, p).toBe(false); }
    expect(flagsFor('rolled-back')).toEqual(flagsFor('old'));
    // the one-way upload may only run while the Mesh runs (it replaces old sync's push, never joins it)
    for (const p of PHASES) if (flagsFor(p).backupLane) expect(flagsFor(p).mesh).toBe(true);
  });

  it('in every list of actions, everything that turns a side OFF comes before anything that turns the other ON', () => {
    for (const p of PHASES) {
      const a = actionsFor(p);
      const firstMeshOn = a.indexOf('start-mesh'); const lastOldOff = a.lastIndexOf('disable-old-pull');
      if (firstMeshOn >= 0) expect(lastOldOff, p).toBeLessThan(firstMeshOn);
      const oldOn = a.indexOf('enable-old-pull'); const meshOff = a.lastIndexOf('stop-mesh');
      if (oldOn >= 0) expect(meshOff, p).toBeLessThan(oldOn);
      const ex = a.indexOf('export-store-to-old'); if (ex >= 0) expect(a.indexOf('stop-mesh'), p).toBeLessThan(ex);
    }
  });

  it('the happy path, one step at a time; a late or repeated event is ignored and never saved', () => {
    let s = initialState();
    const go = (e: SwitchEvent, want: Phase): void => { const r = step(s, e); expect(r.changed).toBe(true); expect(r.state.phase).toBe(want); expect(r.state.epoch).toBe(s.epoch + 1); s = r.state; };
    go({ type: 'update-arrived' }, 'finishing-old'); go({ type: 'last-sync-ok' }, 'old-stopped'); go({ type: 'old-off-confirmed' }, 'importing'); go({ type: 'import-done' }, 'mesh');
    for (const e of [{ type: 'update-arrived' }, { type: 'last-sync-ok' }, { type: 'import-done' }, { type: 'export-done' }, { type: 'rearm' }] as SwitchEvent[]) expect(step(s, e).changed, e.type).toBe(false);
    go({ type: 'rollback' }, 'rolling-back'); go({ type: 'export-done' }, 'rolled-back'); go({ type: 'rearm' }, 'old');
  });

  it('a failed last sync stays on old sync, says why, and a rollback in the middle of the last sync cancels the switch', () => {
    let s = step(initialState(), { type: 'update-arrived' }).state;
    s = step(s, { type: 'last-sync-failed', reason: 'push-refused' }).state;
    expect(s.phase).toBe('old'); expect(s.lastSyncFailure).toBe('push-refused');
    s = step(s, { type: 'update-arrived' }).state;
    s = step(s, { type: 'rollback' }).state;
    expect(s.phase).toBe('old');
    expect(step(s, { type: 'last-sync-ok' }).changed).toBe(false);   // the late result of the cancelled sync does nothing
  });

  it('rollback from every phase ends at old behaviour or on the way there, never anywhere new', () => {
    const want: Record<Phase, Phase> = { old: 'old', 'finishing-old': 'old', 'old-stopped': 'rolled-back', importing: 'rolling-back', mesh: 'rolling-back', 'rolling-back': 'rolling-back', 'rolled-back': 'rolled-back' };
    for (const p of PHASES) expect(step(at(p), { type: 'rollback' }).state.phase, p).toBe(want[p]);
  });

  it('a stuck reason is saved once (not on every retry) and cleared when the phase moves on', () => {
    let s = at('importing');
    const r1 = step(s, { type: 'import-failed', reason: 'x' }); expect(r1.changed).toBe(true); expect(r1.state.stuck).toBe('x');
    expect(step(r1.state, { type: 'import-failed', reason: 'x' }).changed).toBe(false);
    s = step(r1.state, { type: 'import-done' }).state; expect(s.stuck).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------ a world with kills
class Killed extends Error {}
/** The real world the effects change: which syncs are running right now. The invariant is checked after EVERY change, not only at the end of a step. */
class World {
  oldPull = true; mesh = false; lane = false; ops = 0; killAt = -1; killAfter = false;
  imported = 0; exported = 0;
  both(): boolean { return this.oldPull && this.mesh; }
  /** Count a disk-changing step; throw at the chosen one (before it happens, or just after, like a kill between the write and its acknowledgement). */
  tick(): { after(): void } {
    const n = this.ops++;
    if (n === this.killAt && !this.killAfter) throw new Killed(`kill before op ${n}`);
    return { after: () => { if (n === this.killAt && this.killAfter) throw new Killed(`kill after op ${n}`); } };
  }
}
class MemStorage implements SwitchStorage {
  saved: SwitchState | null = null;
  constructor(private readonly w: World) {}
  async load() { return { state: this.saved, problem: null }; }
  async save(s: SwitchState): Promise<void> { const t = this.w.tick(); this.saved = structuredClone(s); t.after(); }
}
function effectsFor(w: World, script: () => Outcome): SwitchEffects {
  return {
    async run(a: Action): Promise<Outcome | void> {
      const t = w.tick();
      expect(w.both(), `before ${a}`).toBe(false);
      let out: Outcome | void = undefined;
      switch (a) {
        case 'disable-old-pull': w.oldPull = false; break;
        case 'enable-old-pull': w.oldPull = true; break;
        case 'stop-mesh': w.mesh = false; break;
        case 'start-mesh': w.mesh = true; break;
        case 'start-backup-lane': w.lane = true; break;
        case 'stop-backup-lane': w.lane = false; break;
        case 'run-last-sync': out = script(); break;
        case 'run-import': out = script(); if (out.ok) w.imported++; break;
        case 'export-store-to-old': out = script(); if (out.ok) w.exported++; break;
      }
      expect(w.both(), `after ${a}`).toBe(false);          // THE INVARIANT, after every single action
      t.after();
      return out;
    },
  };
}
const okAll = (): Outcome => ({ ok: true });
/** What a running world must look like once a phase has settled (after the actions of the phase ran). */
function expectSettled(w: World, s: SwitchState): void {
  switch (s.phase) {
    case 'old': case 'finishing-old': case 'rolled-back': expect([w.oldPull, w.mesh], s.phase).toEqual([true, false]); break;
    case 'importing': case 'mesh': expect([w.oldPull, w.mesh], s.phase).toEqual([false, true]); break;
    case 'rolling-back': expect([w.oldPull, w.mesh], s.phase).toEqual([false, false]); break;
    case 'old-stopped': expect(w.mesh, s.phase).toBe(false); break;
  }
}
/** A reboot: a new driver on the same saved phase and the same world, kills off, every action succeeds. */
async function cleanResume(w: World, st: SwitchStorage): Promise<SwitchState> {
  w.killAt = -1;
  const d = new SwitchDriver(st, effectsFor(w, okAll));
  return d.resume();
}

describe('a kill at every step', () => {
  async function killEverywhere(first: SwitchEvent[], want: Phase, wantImported?: number): Promise<number> {
    // count the steps of an unkilled run, then kill before and after each one
    const probe = new World(); const probeStore = new MemStorage(probe);
    const pd = new SwitchDriver(probeStore, effectsFor(probe, okAll));
    for (const e of first) await pd.dispatch(e);
    const total = probe.ops; expect(pd.state().phase).toBe(want);
    for (let k = 0; k < total; k++) for (const after of [false, true]) {
      const w = new World(); const st = new MemStorage(w); w.killAt = k; w.killAfter = after;
      const d = new SwitchDriver(st, effectsFor(w, okAll));
      let killed = false;
      try { for (const e of first) await d.dispatch(e); } catch (e) { if (!(e instanceof Killed)) throw e; killed = true; }
      // right after the kill: never both, and the saved phase names at most one side
      expect(w.both(), `kill ${k}${after ? ' after' : ''}`).toBe(false);
      if (st.saved) { const f = flagsFor(st.saved.phase); expect(f.oldTwoWay && f.mesh).toBe(false); }
      // the start-up after the kill: replays the events a release start-up would send again, with every action succeeding
      let s = await cleanResume(w, st);
      if (killed) { const w2 = w; const d2 = new SwitchDriver(st, effectsFor(w2, okAll)); await d2.resume(); for (const e of first) await d2.dispatch(e); s = d2.state(); }
      expect(s.phase, `kill ${k}${after ? ' after' : ''}`).toBe(want);
      expectSettled(w, s);
      if (wantImported !== undefined) expect(w.imported).toBeGreaterThanOrEqual(wantImported);
    }
    return total;
  }

  it('switching: a kill before or after every save and every action, then a restart, always ends on the Mesh with old sync off', async () => {
    const n = await killEverywhere([{ type: 'update-arrived' }], 'mesh', 1);
    expect(n).toBeGreaterThan(8);                           // the walk really covered the whole path
  });

  it('rolling back from the Mesh: a kill at every step, then a restart, always ends on old behaviour', async () => {
    // the first events are NOT killed: the device is already on the Mesh
    const n = await (async () => {
      const probe = new World(); const probeStore = new MemStorage(probe);
      const pd = new SwitchDriver(probeStore, effectsFor(probe, okAll));
      await pd.dispatch({ type: 'update-arrived' }); const start = probe.ops; await pd.dispatch({ type: 'rollback' });
      expect(pd.state().phase).toBe('rolled-back'); expect(probe.oldPull).toBe(true); expect(probe.mesh).toBe(false);
      for (let k = start; k < probe.ops; k++) for (const after of [false, true]) {
        const w = new World(); const st = new MemStorage(w);
        const d = new SwitchDriver(st, effectsFor(w, okAll)); await d.dispatch({ type: 'update-arrived' });
        w.killAt = k; w.killAfter = after;
        let killed = false;
        try { await d.dispatch({ type: 'rollback' }); } catch (e) { if (!(e instanceof Killed)) throw e; killed = true; }
        expect(w.both(), `kill ${k}`).toBe(false);
        // the later release sends `rollback` at every start until it has taken effect, so a lost event arrives again
        await cleanResume(w, st);
        const d2 = new SwitchDriver(st, effectsFor(w, okAll)); await d2.resume(); await d2.dispatch({ type: 'rollback' });
        const s = d2.state();
        expect(killed || s.phase === 'rolled-back').toBe(true);
        expect(s.phase, `kill ${k}${after ? ' after' : ''}`).toBe('rolled-back');
        expectSettled(w, s);
        expect(w.oldPull).toBe(true);                       // exactly the old behaviour
      }
      return probe.ops - start;
    })();
    expect(n).toBeGreaterThan(3);
  });

  it('an import that cannot finish keeps the device on the Mesh phase "importing" with the reason saved, and a retry finishes it', async () => {
    const w = new World(); const st = new MemStorage(w);
    let calls = 0;
    const d = new SwitchDriver(st, effectsFor(w, () => (++calls === 2 ? { ok: false, reason: '2 chats could not be read' } : { ok: true })));
    await d.dispatch({ type: 'update-arrived' });        // call 1 = last sync ok, call 2 = import fails
    expect(d.state()).toMatchObject({ phase: 'importing', stuck: '2 chats could not be read' });
    expect(w.mesh).toBe(true); expect(w.oldPull).toBe(false);
    await d.retry();
    expect(d.state()).toMatchObject({ phase: 'mesh', stuck: null });
  });

  it('a failed last sync never starts the Mesh and old sync keeps running', async () => {
    const w = new World(); const st = new MemStorage(w);
    const d = new SwitchDriver(st, effectsFor(w, () => ({ ok: false, reason: 'the push was refused' })));
    await d.dispatch({ type: 'update-arrived' });
    expect(d.state()).toMatchObject({ phase: 'old', lastSyncFailure: 'the push was refused' });
    expect([w.oldPull, w.mesh]).toEqual([true, false]);
  });
});

describe('random event orders and kills never break the invariant (property)', () => {
  it('400 seeded runs of random events, random failures and random kills: never both on; a clean restart always settles on old, the Mesh or rolled back', async () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed); const w = new World(); const st = new MemStorage(w);
      const script = (): Outcome => (r() < 0.25 ? { ok: false, reason: 'random failure' } : { ok: true });
      let d = new SwitchDriver(st, effectsFor(w, script));
      for (let i = 0; i < 25; i++) {
        w.killAt = r() < 0.25 ? w.ops + Math.floor(r() * 6) : -1; w.killAfter = r() < 0.5;
        try {
          if (r() < 0.2) d = new SwitchDriver(st, effectsFor(w, script));            // a restart
          if (r() < 0.3) await d.resume(); else await d.dispatch(EVENTS[Math.floor(r() * EVENTS.length)]);
        } catch (e) { if (!(e instanceof Killed)) throw e; d = new SwitchDriver(st, effectsFor(w, script)); }
        expect(w.both(), `seed ${seed} step ${i}`).toBe(false);
        if (st.saved) { const f = flagsFor(st.saved.phase); expect(f.oldTwoWay && f.mesh).toBe(false); }
      }
      const s = await cleanResume(w, st);
      expect(['old', 'mesh', 'rolled-back'], `seed ${seed}: ${s.phase}`).toContain(s.phase);
      // a phase that is stuck for a named reason is a failure that the clean (all-ok) restart has just cleared
      expect(s.stuck).toBeNull();
      expectSettled(w, s);
    }
  }, 60_000);
});

describe('the saved phase on disk', () => {
  it('is read back, survives a damaged copy, and with both copies damaged NOTHING runs (fails safe) and the failure is loud', async () => {
    const dir = path.join(tmp('switch-'), 'switchover');
    const storage = new FileSwitchStorage(dir);
    expect(await storage.load()).toEqual({ state: null, problem: null });          // never switched
    const w = new World(); const d = new SwitchDriver(storage, effectsFor(w, okAll));
    await d.dispatch({ type: 'update-arrived' });
    expect((await storage.load()).state?.phase).toBe('mesh');
    // the main copy is torn mid-write: the second copy answers
    fs.truncateSync(path.join(dir, 'state.json'), 7);
    expect((await storage.load()).state?.phase).toBe('mesh');
    // an OLDER copy left behind by a kill between the two writes never beats the newer one
    const newer = await storage.load(); await storage.save({ ...newer.state!, epoch: newer.state!.epoch + 1, phase: 'rolling-back' });
    fs.writeFileSync(path.join(dir, 'state.copy.json'), fs.readFileSync(path.join(dir, 'state.json')).toString().replace('rolling-back', 'mesh'));  // a copy whose checksum no longer matches
    expect((await storage.load()).state?.phase).toBe('rolling-back');
    // both damaged
    fs.writeFileSync(path.join(dir, 'state.json'), 'garbage'); fs.writeFileSync(path.join(dir, 'state.copy.json'), '');
    const l = await storage.load(); expect(l.state).toBeNull(); expect(l.problem).toMatch(/unreadable/);
    const w2 = new World(); w2.oldPull = false;
    const d2 = new SwitchDriver(storage, effectsFor(w2, okAll));
    await d2.load();
    expect(d2.flags()).toEqual({ oldTwoWay: false, mesh: false, backupLane: false });
    await expect(d2.dispatch({ type: 'update-arrived' })).rejects.toThrow(/unreadable/);
    expect(w2.mesh).toBe(false);
  });

  it('refuses a relative folder', () => { expect(() => new FileSwitchStorage('switchover')).toThrow(/absolute/); });
});
