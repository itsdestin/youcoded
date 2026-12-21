import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs'; import os from 'os'; import path from 'path';
import { Quarantine, repairHomeForks, runSlugRepair } from '../src/main/conversations/slug-repair';
import { classifyPair, heldForkIds } from '../src/main/conversations/slug-repair-state';
import { ccProjectSlug } from '../src/main/slug-encoding';
import { createConversationStore } from '../src/main/conversations/conversation-store';

const L = (uuid: string) => JSON.stringify({ type: 'user', uuid, message: {} }) + '\n';
let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
const write = (name: string, content: string) => {
  const p = path.join(tmp, name); fs.writeFileSync(p, content); return p;
};

describe('classifyPair — the merge-safety contract', () => {
  it('identical bytes → identical', async () => {
    const a = write('a.jsonl', L('u1') + L('u2'));
    const b = write('b.jsonl', L('u1') + L('u2'));
    expect(await classifyPair(a, b)).toBe('identical');
  });
  it('strict subset → wrong-is-subset', async () => {
    const a = write('a.jsonl', L('u1'));
    const b = write('b.jsonl', L('u1') + L('u2'));
    expect(await classifyPair(a, b)).toBe('wrong-is-subset');
  });
  it('strict superset → wrong-is-superset', async () => {
    const a = write('a.jsonl', L('u1') + L('u2') + L('u3'));
    const b = write('b.jsonl', L('u1') + L('u2'));
    expect(await classifyPair(a, b)).toBe('wrong-is-superset');
  });
  it('bidirectional divergence → fork (NEVER merged)', async () => {
    const a = write('a.jsonl', L('u1') + L('uA'));
    const b = write('b.jsonl', L('u1') + L('uB'));
    expect(await classifyPair(a, b)).toBe('fork');
  });
  it('equal uuid sets but different bytes (metadata drift) → wrong-is-subset (correct-dir copy wins)', async () => {
    const a = write('a.jsonl', L('u1') + JSON.stringify({ type: 'mode' }) + '\n');
    const b = write('b.jsonl', L('u1') + JSON.stringify({ type: 'last-prompt' }) + '\n');
    expect(await classifyPair(a, b)).toBe('wrong-is-subset');
  });
  it('same uuid, same set, but the shared message content diverges → fork (never subset)', async () => {
    const a = write('a.jsonl', JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'truncat' } }) + '\n' + L('u2'));
    const b = write('b.jsonl', JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'truncated properly' } }) + '\n' + L('u2'));
    expect(await classifyPair(a, b)).toBe('fork');
  });
  it('empty vs empty → identical', async () => {
    const a = write('a.jsonl', '');
    const b = write('b.jsonl', '');
    expect(await classifyPair(a, b)).toBe('identical');
  });
  it('empty wrongCopy vs non-empty correctCopy → wrong-is-subset', async () => {
    const a = write('a.jsonl', '');
    const b = write('b.jsonl', L('u1') + L('u2'));
    expect(await classifyPair(a, b)).toBe('wrong-is-subset');
  });
  it('non-empty wrongCopy vs empty correctCopy → wrong-is-superset', async () => {
    const a = write('a.jsonl', L('u1') + L('u2'));
    const b = write('b.jsonl', '');
    expect(await classifyPair(a, b)).toBe('wrong-is-superset');
  });
});

describe('Quarantine', () => {
  it('moves preserving home-relative path and writes the decision log', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qhome-'));
    const victim = path.join(home, '.claude', 'projects', 'slug', 's.jsonl');
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'x');
    const q = new Quarantine(home);
    expect(q.move(victim, 'test')).toBe(true);
    expect(fs.existsSync(victim)).toBe(false);
    expect(fs.readFileSync(path.join(q.dir, '.claude', 'projects', 'slug', 's.jsonl'), 'utf8')).toBe('x');
    expect(fs.readFileSync(path.join(q.dir, 'decisions.log'), 'utf8')).toContain('MOVE');
  });
  it('quarantine root is under .youcoded, NEVER under .claude/projects', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qhome-'));
    const q = new Quarantine(home);
    expect(q.dir.startsWith(path.join(home, '.youcoded', 'repair-quarantine'))).toBe(true);
  });
});

describe('repairHomeForks', () => {
  const F = (uuid: string, cwd: string) => JSON.stringify({ type: 'user', uuid, cwd }) + '\n';
  const old = new Date(Date.now() - 60 * 60 * 1000);            // 1h ago — not live
  const age = (p: string) => fs.utimesSync(p, old, old);

  function makeHome() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r61-'));
    const P = path.join(home, 'My Proj, & Stuff');
    fs.mkdirSync(P, { recursive: true });
    const projectsDir = path.join(home, '.claude', 'projects');
    const homeSlugDir = path.join(projectsDir, ccProjectSlug(home));
    fs.mkdirSync(homeSlugDir, { recursive: true });
    const quarantine = new Quarantine(home);
    const opts = { projectsDir, homeDir: home, knownFolders: [P], quarantine };
    return { home, P, projectsDir, homeSlugDir, quarantine, opts };
  }

  it('R2-owned foreign transcript with NO correct copy is MOVED to the correct dir', async () => {
    const h = makeHome();
    const f = path.join(h.homeSlugDir, 's1.jsonl');
    fs.writeFileSync(f, F('u1', h.P)); age(f);
    const out = await repairHomeForks(h.opts);
    const dest = path.join(h.projectsDir, ccProjectSlug(h.P), 's1.jsonl');
    expect(out).toEqual([{ sessionId: 's1', homeFolder: h.P, kind: 'moved', paths: [dest] }]);
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(dest)).toBe(true);
  });

  it('identical copy in the $HOME dir is quarantined; correct copy untouched', async () => {
    const h = makeHome();
    const correctDir = path.join(h.projectsDir, ccProjectSlug(h.P));
    fs.mkdirSync(correctDir, { recursive: true });
    const wrong = path.join(h.homeSlugDir, 's2.jsonl');
    const correct = path.join(correctDir, 's2.jsonl');
    fs.writeFileSync(wrong, F('u1', h.P)); fs.writeFileSync(correct, F('u1', h.P));
    age(wrong); age(correct);
    await repairHomeForks(h.opts);
    expect(fs.existsSync(wrong)).toBe(false);
    expect(fs.existsSync(correct)).toBe(true);
    expect(fs.existsSync(path.join(h.quarantine.dir, path.relative(h.home, wrong)))).toBe(true);
  });

  it('fork: NOTHING moves — both copies snapshotted, disk byte-identical', async () => {
    const h = makeHome();
    const correctDir = path.join(h.projectsDir, ccProjectSlug(h.P));
    fs.mkdirSync(correctDir, { recursive: true });
    const wrong = path.join(h.homeSlugDir, 's3.jsonl');
    const correct = path.join(correctDir, 's3.jsonl');
    fs.writeFileSync(wrong, F('u1', h.P) + F('uA', h.home));    // diverges one way
    fs.writeFileSync(correct, F('u1', h.P) + F('uB', h.P));     // …and the other
    age(wrong); age(correct);
    const before = [fs.readFileSync(wrong, 'utf8'), fs.readFileSync(correct, 'utf8')];
    const out = await repairHomeForks(h.opts);
    expect(out[0].kind).toBe('fork-surfaced');
    expect(fs.readFileSync(wrong, 'utf8')).toBe(before[0]);
    expect(fs.readFileSync(correct, 'utf8')).toBe(before[1]);
    expect(fs.readFileSync(path.join(h.quarantine.dir, 'decisions.log'), 'utf8')).toContain('ATTENTION fork s3');
    // (review fix, MINOR) both snapshots physically landed in quarantine.
    expect(fs.readFileSync(path.join(h.quarantine.dir, path.relative(h.home, wrong)), 'utf8')).toBe(before[0]);
    expect(fs.readFileSync(path.join(h.quarantine.dir, path.relative(h.home, correct)), 'utf8')).toBe(before[1]);
  });

  it('correct-dir copy is a strict subset of the $HOME copy: quarantine it, promote the superset', async () => {
    const h = makeHome();
    const correctDir = path.join(h.projectsDir, ccProjectSlug(h.P));
    fs.mkdirSync(correctDir, { recursive: true });
    const wrong = path.join(h.homeSlugDir, 's6.jsonl');
    const correct = path.join(correctDir, 's6.jsonl');
    const supersetBytes = F('u1', h.P) + F('u2', h.P);
    const subsetBytes = F('u1', h.P);
    fs.writeFileSync(wrong, supersetBytes);
    fs.writeFileSync(correct, subsetBytes);
    age(wrong); age(correct);
    const out = await repairHomeForks(h.opts);
    expect(out).toEqual([{ sessionId: 's6', homeFolder: h.P, kind: 'replaced-with-superset', paths: [correct] }]);
    expect(fs.existsSync(wrong)).toBe(false);
    expect(fs.readFileSync(correct, 'utf8')).toBe(supersetBytes);
    const quarantinedCorrect = path.join(h.quarantine.dir, path.relative(h.home, correct));
    expect(fs.readFileSync(quarantinedCorrect, 'utf8')).toBe(subsetBytes);
  });

  it('correct-dir copy is superset-eligible but currently live: pair is deferred, nothing moves', async () => {
    const h = makeHome();
    const correctDir = path.join(h.projectsDir, ccProjectSlug(h.P));
    fs.mkdirSync(correctDir, { recursive: true });
    const wrong = path.join(h.homeSlugDir, 's7.jsonl');
    const correct = path.join(correctDir, 's7.jsonl');
    const supersetBytes = F('u1', h.P) + F('u2', h.P);
    const subsetBytes = F('u1', h.P);
    fs.writeFileSync(wrong, supersetBytes); age(wrong);
    fs.writeFileSync(correct, subsetBytes);                    // fresh mtime = live; NOT aged
    const out = await repairHomeForks(h.opts);
    expect(out).toEqual([{ sessionId: 's7', homeFolder: h.P, kind: 'deferred-live', paths: [wrong, correct] }]);
    expect(fs.existsSync(wrong)).toBe(true);
    expect(fs.readFileSync(wrong, 'utf8')).toBe(supersetBytes);
    expect(fs.existsSync(correct)).toBe(true);
    expect(fs.readFileSync(correct, 'utf8')).toBe(subsetBytes);
    expect(fs.existsSync(h.quarantine.dir)).toBe(false);
  });

  it('top-level only: a subagent jsonl below the dir is never touched', async () => {
    const h = makeHome();
    const agent = path.join(h.homeSlugDir, 'sess-id', 'subagents', 'agent-x.jsonl');
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    fs.writeFileSync(agent, F('u1', h.P)); age(agent);
    expect(await repairHomeForks(h.opts)).toEqual([]);
    expect(fs.existsSync(agent)).toBe(true);
  });

  it('live file (fresh mtime) is deferred, not touched', async () => {
    const h = makeHome();
    const f = path.join(h.homeSlugDir, 's4.jsonl');
    fs.writeFileSync(f, F('u1', h.P));                          // fresh mtime = live
    const out = await repairHomeForks(h.opts);
    expect(out).toEqual([{ sessionId: 's4', homeFolder: '', kind: 'deferred-live', paths: [f] }]);
    expect(fs.existsSync(f)).toBe(true);
  });

  it('a transcript whose first cwd IS $HOME is left alone (legitimate resident)', async () => {
    const h = makeHome();
    const f = path.join(h.homeSlugDir, 's5.jsonl');
    fs.writeFileSync(f, F('u1', h.home)); age(f);
    expect(await repairHomeForks(h.opts)).toEqual([]);
    expect(fs.existsSync(f)).toBe(true);
  });
});

// Hoisted to file scope (Task 17): shared by repairRecordsAndSpace (§6.2) and
// runSlugRepair (§6.0/§6.5) test blocks.
const F = (uuid: string, cwd: string) => JSON.stringify({ type: 'user', uuid, cwd }) + '\n';
const old = new Date(Date.now() - 60 * 60 * 1000);
const age = (p: string) => fs.utimesSync(p, old, old);

function makeWorld() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'r-world-'));
  const P = path.join(home, 'PAF Proj, & Co');
  fs.mkdirSync(P, { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects');
  const correctDir = path.join(projectsDir, ccProjectSlug(P));
  fs.mkdirSync(correctDir, { recursive: true });
  const store = createConversationStore(path.join(home, 'Conversations'));
  const quarantine = new Quarantine(home);
  const opts = { projectsDir, homeDir: home, knownFolders: [P], quarantine, store };
  return { home, P, correctDir, store, quarantine, opts, bucket: path.basename(P) };
}

describe('runSlugRepair — holding diverged copies', () => {
  it('a surfaced fork gets a store note when the record note is empty', async () => {
    const w = makeWorld();
    const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
    fs.mkdirSync(homeSlugDir, { recursive: true });
    const wrong = path.join(homeSlugDir, 'sF.jsonl');
    const correct = path.join(w.correctDir, 'sF.jsonl');
    fs.writeFileSync(wrong, F('u1', w.P) + F('uA', w.home));
    fs.writeFileSync(correct, F('u1', w.P) + F('uB', w.P));
    age(wrong); age(correct);
    await w.store.upsert({ id: 'sF', provider: 'claude', projectName: w.bucket, originalPath: w.P, transcriptRef: `claude/transcripts/${w.bucket}/sF.jsonl` });
    await runSlugRepair({ ...w.opts, stateFile: path.join(w.home, '.youcoded', 'state.json') });
    expect((await w.store.get('claude', 'sF'))?.note).toContain('two diverged copies');
  });

  it('a rejecting setNote does not reject runSlugRepair, and the state file still lists the fork id', async () => {
    const w = makeWorld();
    const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
    fs.mkdirSync(homeSlugDir, { recursive: true });
    const wrong = path.join(homeSlugDir, 'sG.jsonl');
    const correct = path.join(w.correctDir, 'sG.jsonl');
    fs.writeFileSync(wrong, F('u1', w.P) + F('uA', w.home));
    fs.writeFileSync(correct, F('u1', w.P) + F('uB', w.P));
    age(wrong); age(correct);
    // A store whose setNote always rejects (simulates a mutateRecord lock
    // timeout — conversation-store.ts:166) — every other method is the
    // real store's, so upsert/get behave normally.
    const flakyStore = {
      ...w.store,
      setNote: async () => { throw new Error('conversation-store: could not write claude/sG (lock timeout)'); },
    };
    const stateFile = path.join(w.home, '.youcoded', 'state.json');
    await expect(runSlugRepair({ ...w.opts, store: flakyStore as typeof w.store, stateFile })).resolves.toBeUndefined();
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(state.surfacedForks).toEqual([{ id: 'sG', paths: [wrong, correct] }]);
  });

  it('points a record that names the home folder back at the real folder once the stray copy is gone', async () => {
    const w = makeWorld();
    const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
    fs.mkdirSync(homeSlugDir, { recursive: true });
    const wrong = path.join(homeSlugDir, 'sR.jsonl');
    fs.writeFileSync(wrong, F('u1', w.P)); age(wrong);
    await w.store.upsert({ id: 'sR', provider: 'claude', projectName: 'x', originalPath: w.home, transcriptRef: 'claude/transcripts/x/sR.jsonl' });
    await runSlugRepair({ ...w.opts, stateFile: path.join(w.home, 'state.json') });
    expect((await w.store.get('claude', 'sR'))?.originalPath).toBe(w.P);
  });

  it('reads an older state file that lists bare ids as held', () => {
    const file = write('old-state.json', JSON.stringify({ v: 1, deferred: { x: 1 }, surfacedForks: ['x', 42] }));
    expect([...heldForkIds(file)]).toEqual(['x']);
  });

  describe('fork hold', () => {
    it('a fork-surfaced run writes the session id into surfacedForks in the state file', async () => {
      const w = makeWorld();
      const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
      fs.mkdirSync(homeSlugDir, { recursive: true });
      const wrong = path.join(homeSlugDir, 'fh1.jsonl');
      const correct = path.join(w.correctDir, 'fh1.jsonl');
      fs.writeFileSync(wrong, F('u1', w.P) + F('uA', w.home));
      fs.writeFileSync(correct, F('u1', w.P) + F('uB', w.P));
      age(wrong); age(correct);
      const stateFile = path.join(w.home, '.youcoded', 'state.json');
      await runSlugRepair({ ...w.opts, stateFile });
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      // Review fix (IMPORTANT 2): surfacedForks now records the fork's paths
      // alongside its id, so a later run can tell "user resolved it" (a
      // recorded path vanished) apart from "this run's scan just didn't
      // reach it" (silence).
      expect(state.surfacedForks).toEqual([{ id: 'fh1', paths: [wrong, correct] }]);
    });

    it('a second run on an already-held fork creates no new snapshot files, still surfaces fork-surfaced', async () => {
      const w = makeWorld();
      const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
      fs.mkdirSync(homeSlugDir, { recursive: true });
      const wrong = path.join(homeSlugDir, 'fh2.jsonl');
      const correct = path.join(w.correctDir, 'fh2.jsonl');
      fs.writeFileSync(wrong, F('u1', w.P) + F('uA', w.home));
      fs.writeFileSync(correct, F('u1', w.P) + F('uB', w.P));
      age(wrong); age(correct);
      const stateFile = path.join(w.home, '.youcoded', 'state.json');
      const quarantineRoot = path.join(w.home, '.youcoded', 'repair-quarantine');

      // Each run gets its OWN quarantine (quarantine: undefined lets
      // runSlugRepair default to `new Quarantine(homeDir)`) so the second
      // run's directory can be inspected in isolation — a shared quarantine
      // would make "no new files" ambiguous with "no files added this call".
      await runSlugRepair({ ...w.opts, quarantine: undefined, stateFile }); // run 1 — fresh hold
      const dirsAfterFirst = fs.readdirSync(quarantineRoot);
      expect(dirsAfterFirst).toHaveLength(1);
      const firstDir = path.join(quarantineRoot, dirsAfterFirst[0]);
      expect(fs.existsSync(path.join(firstDir, path.relative(w.home, wrong)))).toBe(true);
      expect(fs.existsSync(path.join(firstDir, path.relative(w.home, correct)))).toBe(true);

      // Guarantee a distinct ISO-millisecond quarantine dir name for run 2.
      await new Promise((r) => setTimeout(r, 5));
      await runSlugRepair({ ...w.opts, quarantine: undefined, stateFile }); // run 2 — already held
      const dirsAfterSecond = fs.readdirSync(quarantineRoot).filter((d) => !dirsAfterFirst.includes(d));
      expect(dirsAfterSecond).toHaveLength(1);
      const secondDir = path.join(quarantineRoot, dirsAfterSecond[0]);

      const countFiles = (dir: string): number => fs.readdirSync(dir, { withFileTypes: true })
        .reduce((n, e) => n + (e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1), 0);
      expect(countFiles(secondDir)).toBe(1); // decisions.log only — no re-snapshotted files

      const log = fs.readFileSync(path.join(secondDir, 'decisions.log'), 'utf8');
      expect(log).toContain('SKIP-SNAPSHOT fork fh2: snapshots already held from a prior run');
      expect(log).toContain('ATTENTION fork fh2'); // still surfaced, not silently dropped

      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      // Still held after run 2 — proves the auto-release logic did NOT drop
      // it, which only happens if run 2 actually re-found it as a fork.
      expect(state.surfacedForks).toEqual([{ id: 'fh2', paths: [wrong, correct] }]);
    });

    it('a run where the fork is gone (one copy resolved away) drops the id from surfacedForks', async () => {
      const w = makeWorld();
      const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
      fs.mkdirSync(homeSlugDir, { recursive: true });
      const wrong = path.join(homeSlugDir, 'fh3.jsonl');
      const correct = path.join(w.correctDir, 'fh3.jsonl');
      fs.writeFileSync(wrong, F('u1', w.P) + F('uA', w.home));
      fs.writeFileSync(correct, F('u1', w.P) + F('uB', w.P));
      age(wrong); age(correct);
      const stateFile = path.join(w.home, '.youcoded', 'state.json');

      await runSlugRepair({ ...w.opts, stateFile }); // run 1 — surfaces + holds
      let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(state.surfacedForks).toEqual([{ id: 'fh3', paths: [wrong, correct] }]);

      fs.unlinkSync(wrong); // simulate the user resolving the fork themselves

      await runSlugRepair({ ...w.opts, stateFile }); // run 2 — no longer a fork on disk
      // The reader releases it: a recorded copy is gone from disk.
      expect([...heldForkIds(stateFile)]).toEqual([]);
    });

    it('a fork held from a prior run is NOT released when a run silently fails to reach it (both copies still on disk, no finding at all)', async () => {
      const w = makeWorld();
      const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
      fs.mkdirSync(homeSlugDir, { recursive: true });
      const wrong = path.join(homeSlugDir, 'fh4.jsonl');
      const correct = path.join(w.correctDir, 'fh4.jsonl');
      fs.writeFileSync(wrong, F('u1', w.P) + F('uA', w.home));
      fs.writeFileSync(correct, F('u1', w.P) + F('uB', w.P));
      age(wrong); age(correct);
      const stateFile = path.join(w.home, '.youcoded', 'state.json');

      await runSlugRepair({ ...w.opts, stateFile }); // run 1 — surfaces + holds
      const state1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(state1.surfacedForks).toEqual([{ id: 'fh4', paths: [wrong, correct] }]);

      // Run 2: knownFolders no longer includes P (simulates the user un-saving
      // the folder, or readFolders() throwing transiently) — 6.1's scan can't
      // even reach fh4 (its P isn't in knownFolders), so this run produces NO
      // finding for fh4 at all. Both copies are still on disk untouched. An
      // UNRELATED folder Q stands in for P so knownFolders isn't empty (an
      // empty list short-circuits runSlugRepair entirely, which would make
      // this test pass trivially without exercising the release logic).
      const Q = path.join(w.home, 'Other Folder');
      fs.mkdirSync(Q, { recursive: true });
      await runSlugRepair({ ...w.opts, knownFolders: [Q], stateFile });
      const state2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(state2.surfacedForks).toEqual([{ id: 'fh4', paths: [wrong, correct] }]);
      expect(fs.existsSync(wrong)).toBe(true);
      expect(fs.existsSync(correct)).toBe(true);
    });

    it('a fork held from a prior run IS released once the pair converges into a clean subset relation', async () => {
      const w = makeWorld();
      const homeSlugDir = path.join(w.opts.projectsDir, ccProjectSlug(w.home));
      fs.mkdirSync(homeSlugDir, { recursive: true });
      const wrong = path.join(homeSlugDir, 'fh5.jsonl');
      const correct = path.join(w.correctDir, 'fh5.jsonl');
      fs.writeFileSync(wrong, F('u1', w.P) + F('uA', w.home));
      fs.writeFileSync(correct, F('u1', w.P) + F('uB', w.P));
      age(wrong); age(correct);
      const stateFile = path.join(w.home, '.youcoded', 'state.json');

      await runSlugRepair({ ...w.opts, stateFile }); // run 1 — surfaces + holds
      const state1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      expect(state1.surfacedForks).toEqual([{ id: 'fh5', paths: [wrong, correct] }]);

      // Simulate the user trimming the wrong-side copy so it's now a clean
      // uuid subset of the correct copy (no more diverging uA content) —
      // classifyPair now says 'wrong-is-subset' instead of 'fork'.
      fs.writeFileSync(wrong, F('u1', w.P));
      age(wrong);

      await runSlugRepair({ ...w.opts, stateFile }); // run 2 — converged, not a fork anymore
      const state2 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      // Released via the IMPORTANT 2 "positive reclassification" check — this
      // run produced a 'quarantined' finding for fh5, not a 'fork-surfaced' one.
      expect(state2.surfacedForks).toEqual([]);
      expect(fs.existsSync(wrong)).toBe(false); // quarantined, not left on disk
    });
  });
});
