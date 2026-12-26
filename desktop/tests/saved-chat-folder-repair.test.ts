// Repair of chats the old folder-naming bug filed in the wrong place on disk:
// copies under the home folder's own bucket, under the older "orphan" naming
// rule, in the wrong sync-space bucket, or with a record pointing at home.
// Everything runs against real files and a real conversation store.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { classifyPair, Quarantine, repairHomeForks, repairRecordsAndSpace, repairOrphanDirs, runSlugRepair, uuidSet } from '../src/main/conversations/slug-repair';
import { createConversationStore } from '../src/main/conversations/conversation-store';
import { ccProjectSlug } from '../src/main/slug-encoding';
import * as logger from '../src/main/logger';
import { line, makeWorld, removeWorlds, type World } from './helpers/saved-chat-folders';

// The default list of saved folders is read from these two places; they are
// faked here so one scenario can say "managed project only", "saved only", or
// "one source is broken". Every other scenario passes its folders explicitly.
const known = vi.hoisted(() => ({
  managed: [] as Array<{ name: string; path: string }>,
  saved: [] as Array<{ path: string }>,
  managedThrows: false,
  savedThrows: false,
}));
vi.mock('../src/main/sync-spaces/service', () => ({
  getManagedRoots: () => {
    if (known.managedThrows) throw new Error('managed roots unreadable');
    return { listProjects: () => known.managed, personalRoot: '' };
  },
}));
vi.mock('../src/main/saved-folders', () => ({
  readFolders: () => {
    if (known.savedThrows) throw new Error('saved folders unreadable');
    return known.saved;
  },
}));

afterEach(() => {
  removeWorlds();
  vi.restoreAllMocks();
  Object.assign(known, { managed: [], saved: [], managedThrows: false, savedThrows: false });
});

// Message ids -> transcript text, every line running in the project folder.
const msgs = (w: World, ...ids: string[]) => ids.map(i => line(i, w.P)).join('');

describe('telling copies of one chat apart', () => {
  const M = (type: string) => JSON.stringify({ type }) + '\n';
  const U = (content: string) => JSON.stringify({ type: 'user', uuid: 'u1', message: { content } }) + '\n' + line('u2');
  const L = line;
  it.each([
    ['identical bytes', L('u1') + L('u2'), L('u1') + L('u2'), 'identical'],
    ['strict subset', L('u1'), L('u1') + L('u2'), 'wrong-is-subset'],
    ['strict superset', L('u1') + L('u2') + L('u3'), L('u1') + L('u2'), 'wrong-is-superset'],
    ['each side has messages the other lacks (never merged)', L('u1') + L('uA'), L('u1') + L('uB'), 'fork'],
    // WHY: per-turn bookkeeping lines legitimately differ between copies; the project-folder copy wins.
    ['same messages, only bookkeeping lines differ', L('u1') + M('mode'), L('u1') + M('last-prompt'), 'wrong-is-subset'],
    // WHY: a message cut short in one copy must go to a human, never be called a clean subset.
    ['same message ids but one message was cut short', U('truncat'), U('truncated properly'), 'fork'],
    ['both empty', '', '', 'identical'],
    ['empty wrong copy', '', L('u1') + L('u2'), 'wrong-is-subset'],
    ['empty correct copy', L('u1') + L('u2'), '', 'wrong-is-superset'],
  ])('%s -> %s', (_t, wrong, correct, verdict) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-'));
    try {
      fs.writeFileSync(path.join(dir, 'a'), wrong); fs.writeFileSync(path.join(dir, 'b'), correct);
      expect(classifyPair(path.join(dir, 'a'), path.join(dir, 'b'))).toBe(verdict);
      expect(uuidSet(path.join(dir, 'a')).size).toBe(new Set(wrong.match(/"uuid":"[^"]+"/g)).size);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the quarantine folder', () => {
  it('keeps moved files under the app folder, never under the chats tree, and logs each decision', () => {
    const w = makeWorld();
    const victim = w.put(path.join(w.projectsDir, 'slug', 's.jsonl'), 'x');
    expect(w.quarantine.dir.startsWith(path.join(w.home, '.youcoded', 'repair-quarantine'))).toBe(true);
    expect(w.quarantine.move(victim, 'test')).toBe(true);
    expect(fs.existsSync(victim)).toBe(false);
    expect(w.read(w.quarantined(victim))).toBe('x');
    expect(w.decisions()).toContain('MOVE');
  });

  it('retires an emptied folder, but refuses (and says so) to move one that still holds files', () => {
    const w = makeWorld();
    const full = path.join(w.projectsDir, 'full'); w.put(path.join(full, 'a.jsonl'), 'x');
    const empty = path.join(w.projectsDir, 'empty'); fs.mkdirSync(empty, { recursive: true });
    // A file already sits where the folder would land, so the move cannot happen.
    w.put(w.quarantined(full), 'in the way');
    expect(w.quarantine.move(full, 'busy')).toBe(false);
    expect(fs.existsSync(path.join(full, 'a.jsonl'))).toBe(true);
    expect(w.decisions()).toMatch(/SKIP-MOVE/);
    // Emptied folder: its files were already quarantined one by one, so the folder itself just goes.
    fs.mkdirSync(w.quarantined(empty), { recursive: true }); w.put(path.join(w.quarantined(empty), 'kept.jsonl'), 'y');
    expect(w.quarantine.move(empty, 'emptied')).toBe(true);
    expect(fs.existsSync(empty)).toBe(false);
  });
});

// The same decisions apply whether the stray copy sits in the home folder's
// bucket or in an orphan-rule folder; only where it lives and what the finding
// says for a still-open chat differ.
const pairStages = [
  { name: 'home-folder copies', src: (w: World) => w.homeSlugDir, liveHome: () => '',
    run: (w: World, extra = {}) => repairHomeForks({ ...w.opts, ...extra }) },
  { name: 'orphan-folder copies', src: (w: World) => w.orphanDir, liveHome: (w: World) => w.P,
    run: async (w: World, extra = {}) => repairOrphanDirs({ ...w.opts, ...extra }) },
];

describe.each(pairStages)('stray $name', (stage) => {
  // [title, stray copy ids, project copy ids (null = none), stray open now, project copy open now, finding, what happens on disk]
  type Disk = 'promoted' | 'stray-quarantined' | 'swapped' | 'untouched' | 'snapshotted';
  const cases: Array<[string, string[], string[] | null, boolean, boolean, string, Disk]> = [
    ['the only copy moves into the project folder', ['u1'], null, false, false, 'moved', 'promoted'],
    ['an identical stray is quarantined', ['u1'], ['u1'], false, false, 'quarantined', 'stray-quarantined'],
    ['a stray that is a subset is quarantined', ['u1'], ['u1', 'u2'], false, false, 'quarantined', 'stray-quarantined'],
    ['a stray that is a superset replaces the project copy, which is kept in quarantine', ['u1', 'u2'], ['u1'], false, false, 'replaced-with-superset', 'swapped'],
    ['a superset waits while the project copy is being written', ['u1', 'u2'], ['u1'], false, true, 'deferred-live', 'untouched'],
    ['a diverged pair is never merged: both are snapshotted, nothing moves', ['u1', 'uA'], ['u1', 'uB'], false, false, 'fork-surfaced', 'snapshotted'],
    ['a diverged pair waits while the project copy is being written', ['u1', 'uA'], ['u1', 'uB'], false, true, 'deferred-live', 'untouched'],
    ['a stray that is being written right now is left alone', ['u1'], null, true, false, 'deferred-live', 'untouched'],
  ];
  it.each(cases)('%s', async (_t, strayIds, correctIds, strayLive, correctLive, kind, disk) => {
    const w = makeWorld();
    const stray = w.put(path.join(stage.src(w), 's1.jsonl'), msgs(w, ...strayIds), strayLive);
    const strayText = w.read(stray);
    const correct = path.join(w.correctDir, 's1.jsonl');
    if (correctIds) w.put(correct, msgs(w, ...correctIds), correctLive);
    const correctText = correctIds ? w.read(correct) : null;

    const out = await stage.run(w);

    const pairPaths = [stray, correct];
    const expectedPaths = { moved: [correct], quarantined: [stray], 'replaced-with-superset': [correct], 'fork-surfaced': pairPaths,
      'deferred-live': correctIds && !strayLive ? pairPaths : [stray] }[kind];
    expect(out).toEqual([{ sessionId: 's1', homeFolder: kind === 'deferred-live' && strayLive ? stage.liveHome(w) : w.P, kind, paths: expectedPaths }]);
    if (disk === 'promoted') {
      expect(fs.existsSync(stray)).toBe(false); expect(w.read(correct)).toBe(strayText);
    } else if (disk === 'stray-quarantined') {
      expect(fs.existsSync(stray)).toBe(false); expect(w.read(correct)).toBe(correctText);
      expect(w.read(w.quarantined(stray))).toBe(strayText);
    } else if (disk === 'swapped') {
      expect(fs.existsSync(stray)).toBe(false); expect(w.read(correct)).toBe(strayText);
      expect(w.read(w.quarantined(correct))).toBe(correctText);
    } else {
      // Nothing moved and both files are byte-identical to before.
      expect(w.read(stray)).toBe(strayText);
      if (correctText !== null) expect(w.read(correct)).toBe(correctText);
      if (disk === 'untouched') expect(fs.existsSync(w.quarantine.dir)).toBe(false);
      else {
        expect(w.read(w.quarantined(stray))).toBe(strayText);
        expect(w.read(w.quarantined(correct))).toBe(correctText);
        expect(w.decisions()).toMatch(/ATTENTION fork s1/);
      }
    }
  });

  it('a diverged pair already held from an earlier launch is surfaced again but not snapshotted again', async () => {
    const w = makeWorld();
    w.put(path.join(stage.src(w), 'sh.jsonl'), msgs(w, 'u1', 'uA'));
    w.put(path.join(w.correctDir, 'sh.jsonl'), msgs(w, 'u1', 'uB'));
    const out = await stage.run(w, { heldForks: new Set(['sh']) });
    expect(out.map(f => f.kind)).toEqual(['fork-surfaced']);
    expect(w.filesUnder(w.quarantine.dir).map(f => path.basename(f))).toEqual(['decisions.log']);
    expect(w.decisions()).toMatch(/SKIP-SNAPSHOT/);
    expect(w.decisions()).toMatch(/ATTENTION fork sh/);
  });

  it('if the final rename fails nothing is lost and the failure is reported', async () => {
    const w = makeWorld();
    const stray = w.put(path.join(stage.src(w), 'sr.jsonl'), msgs(w, 'u1'));
    const correct = path.join(w.correctDir, 'sr.jsonl');
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
      if (String(b) === correct) throw new Error('disk full');
      return real(a, b);
    });
    // Case 1: no project copy yet, so the promotion itself fails.
    expect(await stage.run(w)).toEqual([{ sessionId: 'sr', homeFolder: w.P, kind: 'rename-failed', paths: [stray] }]);
    expect(fs.existsSync(stray)).toBe(true);
    expect(w.decisions()).toMatch(/ERROR sr/);
    // Case 2: a superset stray; the project copy is already quarantined when the promotion fails.
    fs.rmSync(stray);
    const big = w.put(path.join(stage.src(w), 'sq.jsonl'), msgs(w, 'u1', 'u2'));
    const bigTarget = path.join(w.correctDir, 'sq.jsonl'); w.put(bigTarget, msgs(w, 'u1'));
    vi.mocked(fs.renameSync).mockImplementation((a, b) => {
      if (String(b) === bigTarget) throw new Error('disk full');
      return real(a, b);
    });
    expect(await stage.run(w)).toEqual([{ sessionId: 'sq', homeFolder: w.P, kind: 'rename-failed', paths: [big, w.quarantined(bigTarget)] }]);
    expect(fs.existsSync(big)).toBe(true);
    expect(w.read(w.quarantined(bigTarget))).toBe(msgs(w, 'u1'));
  });
});

describe('home-folder repair only touches chats that truly belong to a saved project', () => {
  const nested = (w: World) => path.join(w.homeSlugDir, 'sess', 'subagents', 'agent-x.jsonl');
  it.each([
    ['a helper-agent file below the chat folder', (w: World) => w.put(nested(w), line('u1', w.P))],
    ['a chat that really started in the home folder', (w: World) => w.put(path.join(w.homeSlugDir, 's.jsonl'), line('u1', w.home))],
    ['a chat from a folder that is not saved', (w: World) => w.put(path.join(w.homeSlugDir, 's.jsonl'), line('u1', path.join(w.home, 'Elsewhere')))],
    ['a chat with no folder recorded', (w: World) => w.put(path.join(w.homeSlugDir, 's.jsonl'), line('u1'))],
    ['a chat that began on another computer', (w: World) => w.put(path.join(w.homeSlugDir, 's.jsonl'), line('u1', 'C:\\Users\\peer\\proj'))],
  ])('leaves %s alone', async (_t, setup) => {
    const w = makeWorld();
    const file = setup(w);
    expect(await repairHomeForks({ ...w.opts, platform: 'linux' })).toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe('orphan-folder repair scope', () => {
  it('skips a project whose two naming rules agree, and one with no project-folder copy at all', async () => {
    const w = makeWorld();
    const plain = path.join(w.home, 'PlainProj'); fs.mkdirSync(plain);
    const same = w.put(path.join(w.projectsDir, ccProjectSlug(plain), 'sX.jsonl'), line('u1', plain), true);
    expect(repairOrphanDirs({ ...w.opts, knownFolders: [plain] })).toEqual([]);
    expect(fs.existsSync(same)).toBe(true);

    const lone = w.put(path.join(w.orphanDir, 's9.jsonl'), line('u1', w.P));
    fs.rmSync(w.correctDir, { recursive: true });
    expect(repairOrphanDirs(w.opts)).toEqual([]);
    expect(fs.existsSync(lone)).toBe(true);
  });

  it('retires the orphan folder once nothing is left in it, but not after a diverged pair', async () => {
    const w = makeWorld();
    w.put(path.join(w.orphanDir, 's5.jsonl'), msgs(w, 'u1'));
    w.put(path.join(w.correctDir, 's5.jsonl'), msgs(w, 'u1'));
    repairOrphanDirs(w.opts);
    expect(fs.existsSync(w.orphanDir)).toBe(false);
    expect(fs.existsSync(w.quarantined(w.orphanDir))).toBe(true);
    expect(w.decisions()).toMatch(/emptied orphan/);

    const w2 = makeWorld();
    w2.put(path.join(w2.orphanDir, 's3.jsonl'), msgs(w2, 'u1', 'uA'));
    w2.put(path.join(w2.correctDir, 's3.jsonl'), msgs(w2, 'u1', 'uB'));
    repairOrphanDirs(w2.opts);
    expect(fs.existsSync(path.join(w2.orphanDir, 's3.jsonl'))).toBe(true);
  });
});

describe('repairing records and the sync-space copies of a chat', () => {
  const run = (w: World, extra = {}) => repairRecordsAndSpace({ ...w.opts, ...extra });
  const space = (w: World, bucket: string, id: string) => path.join(w.lane, bucket, `${id}.jsonl`);

  it('points records at the real project, creates missing ones, then settles to zero findings', async () => {
    const w = makeWorld();
    w.put(path.join(w.correctDir, 's1.jsonl'), msgs(w, 'u1'));
    w.put(path.join(w.correctDir, 's2.jsonl'), msgs(w, 'u1'));
    await w.record('s1', 'destin', w.home); // wrongly filed under the home folder
    const out = await run(w);
    expect(out.map(f => [f.sessionId, f.kind]).sort()).toEqual([['s1', 'record-repaired'], ['s2', 'record-repaired']]);
    for (const id of ['s1', 's2']) {
      const rec = await w.store.get('claude', id);
      expect([rec?.projectName, rec?.originalPath, rec?.transcriptRef]).toEqual([w.bucket, w.P, `claude/transcripts/${w.bucket}/${id}.jsonl`]);
    }
    expect(w.decisions()).toMatch(/RECORD-REPAIR s1/);
    expect(await run(w)).toEqual([]); // nothing left to fix: no churn on later launches
  });

  it('keeps the biggest space copy, quarantines the smaller ones, never merges, and retires only emptied fragment buckets', async () => {
    const w = makeWorld();
    const homeBucket = path.basename(w.home);
    // s3: three copies in fragment buckets, two of them clean subsets of the third.
    w.put(space(w, 'A', 's3'), msgs(w, 'u1', 'u2', 'u3'));
    w.put(space(w, 'B', 's3'), msgs(w, 'u1'));
    w.put(space(w, 'C', 's3'), msgs(w, 'u2'));
    const stranger = w.put(space(w, 'B', 'other'), line('u9', path.join(w.home, 'Elsewhere'))); // keeps bucket B occupied
    // s4: a space-only chat is carried over byte-for-byte.
    const only = msgs(w, 'u1');
    w.put(space(w, 'Change', 's4'), only);
    // s6: filed under the home folder's own bucket, which must survive being emptied.
    w.put(space(w, homeBucket, 's6'), msgs(w, 'u1'));

    const out = await run(w);

    expect(uuidSet(space(w, w.bucket, 's3')).size).toBe(3);
    expect(w.read(space(w, w.bucket, 's4'))).toBe(only);
    expect(fs.existsSync(space(w, w.bucket, 's6'))).toBe(true);
    expect(out.filter(f => f.kind !== 'moved')).toEqual([]);
    expect(out.map(f => f.sessionId).sort()).toEqual(['s3', 's4', 's6']);
    expect((await w.store.get('claude', 's3'))?.projectName).toBe(w.bucket);
    expect(w.read(w.quarantined(space(w, 'B', 's3')))).toBe(msgs(w, 'u1'));
    expect(w.read(w.quarantined(space(w, 'C', 's3')))).toBe(msgs(w, 'u2'));
    for (const gone of ['A', 'C', 'Change']) expect(fs.existsSync(path.join(w.lane, gone))).toBe(false); // emptied fragments retired
    expect(fs.existsSync(path.join(w.lane, 'B'))).toBe(true);        // still holds another chat
    expect(fs.existsSync(stranger)).toBe(true);
    expect(fs.existsSync(path.join(w.lane, homeBucket))).toBe(true); // home bucket and project bucket never retired
    expect(fs.existsSync(path.join(w.lane, w.bucket))).toBe(true);
  });

  it('a chat already in the right bucket with no record only gets its record written (no file move)', async () => {
    const w = makeWorld();
    w.put(space(w, w.bucket, 'sr'), msgs(w, 'u1'));
    w.put(path.join(w.correctDir, 'sr.jsonl'), msgs(w, 'u1'));
    const out = await run(w);
    expect(out).toEqual([{ sessionId: 'sr', homeFolder: w.P, kind: 'record-repaired', paths: [space(w, w.bucket, 'sr')] }]);
    expect((await w.store.get('claude', 'sr'))?.projectName).toBe(w.bucket);
  });

  it('diverged space copies are never merged: snapshotted (once), left in place, no record written', async () => {
    const w = makeWorld();
    const cut = (text: string) => JSON.stringify({ type: 'user', uuid: 'u1', cwd: w.P, message: { content: text } }) + '\n';
    const pairs: Array<[string, string, string]> = [
      ['sd', msgs(w, 'u1', 'uA'), msgs(w, 'u1', 'uB')],       // each has messages the other lacks
      ['sc', cut('truncat'), cut('truncated properly')],       // same ids, one cut short
    ];
    for (const [id, a, b] of pairs) { w.put(space(w, 'A', id), a); w.put(space(w, 'B', id), b); }
    const out = await run(w);
    for (const [id, a, b] of pairs) {
      expect(out.find(f => f.sessionId === id)?.kind).toBe('fork-surfaced');
      expect([w.read(space(w, 'A', id)), w.read(space(w, 'B', id))]).toEqual([a, b]);
      expect(await w.store.get('claude', id)).toBeNull();
      expect(w.read(w.quarantined(space(w, 'A', id)))).toBe(a);
    }
    // The same fork held from a previous launch is surfaced again without new snapshots.
    const before = w.filesUnder(w.quarantine.dir).length;
    const again = await run(w, { heldForks: new Set(['sd', 'sc']) });
    expect(again.map(f => f.kind)).toEqual(['fork-surfaced', 'fork-surfaced']);
    expect(w.filesUnder(w.quarantine.dir)).toHaveLength(before);
    expect(w.decisions()).toMatch(/SKIP-SNAPSHOT/);
  });

  it('waits while any space copy is still being written', async () => {
    const w = makeWorld();
    const a = w.put(space(w, 'A', 'sl'), msgs(w, 'u1', 'u2'));
    const b = w.put(space(w, 'B', 'sl'), msgs(w, 'u1'), true);
    expect(await run(w)).toEqual([{ sessionId: 'sl', homeFolder: w.P, kind: 'deferred-live', paths: [a, b] }]);
    expect(fs.existsSync(a) && fs.existsSync(b)).toBe(true);
    expect(await w.store.get('claude', 'sl')).toBeNull();
  });

  it('settled sessions cause no change: healthy ones, a stray duplicate, legit buckets, and chats from other computers', async () => {
    const w = makeWorld();
    // s10: healthy (record right, its one copy in the right bucket).
    w.put(path.join(w.correctDir, 's10.jsonl'), msgs(w, 'u1'));
    w.put(space(w, w.bucket, 's10'), msgs(w, 'u1'));
    await w.record('s10', w.bucket, w.P);
    // s12: healthy plus a stray subset copy elsewhere: the stray is tidied, but the record is not rewritten.
    w.put(path.join(w.correctDir, 's12.jsonl'), msgs(w, 'u1', 'u2'));
    w.put(space(w, w.bucket, 's12'), msgs(w, 'u1', 'u2'));
    const stray = w.put(space(w, 'Stray', 's12'), msgs(w, 'u1'));
    await w.record('s12', w.bucket, w.P);
    // sH: a real home-folder chat in the home bucket.
    const homeChat = w.put(space(w, 'destin', 'sH'), line('u1', w.home));
    await w.record('sH', 'destin', w.home);
    // s11: sitting in the project folder but it began on a peer computer; its own record must stay.
    w.put(path.join(w.correctDir, 's11.jsonl'), line('u1', 'C:\\Users\\peer\\proj'));
    await w.record('s11', 'peer-project', 'C:\\Users\\peer\\proj');
    const before = await Promise.all(['s10', 's12', 'sH', 's11'].map(id => w.store.get('claude', id)));

    // WHY process.platform, not 'linux': the fixture paths are this machine's own, and
    // on Windows a forced 'linux' reads every C:\\ working folder as another computer's.
    expect(await run(w, { platform: process.platform })).toEqual([]);
    expect(await run(w, { platform: process.platform })).toEqual([]);
    expect(await Promise.all(['s10', 's12', 'sH', 's11'].map(id => w.store.get('claude', id)))).toEqual(before);
    expect(fs.existsSync(stray)).toBe(false);
    expect(fs.existsSync(homeChat)).toBe(true);
    expect(w.decisions()).not.toMatch(/RECORD-REPAIR/);
  });

  it('a chat in one saved project whose folder is another saved project is not claimed by the first', async () => {
    const w = makeWorld();
    const Q = path.join(w.home, 'Other Saved'); fs.mkdirSync(Q);
    w.put(path.join(w.correctDir, 'sx.jsonl'), line('u1', Q));
    expect(await run(w, { knownFolders: [w.P, Q] })).toEqual([]);
    expect(await w.store.get('claude', 'sx')).toBeNull();
  });

  it.each([
    ['with no file move', false],
    ['after the file already moved', true],
  ])('a record write that fails is reported as a record failure, not a rename failure (%s)', async (_t, withMove) => {
    const w = makeWorld();
    w.put(path.join(w.correctDir, 's13.jsonl'), msgs(w, 'u1'));
    if (withMove) w.put(space(w, 'Frag', 's13'), msgs(w, 'u1'));
    await w.record('s13', 'destin', w.home);
    const flaky = { ...w.store, upsert: async () => { throw new Error('lock timeout'); } };
    const out = await run(w, { store: flaky });
    expect(out).toEqual([{ sessionId: 's13', homeFolder: w.P, kind: 'record-repair-failed', paths: withMove ? [space(w, w.bucket, 's13')] : [] }]);
    expect((await w.store.get('claude', 's13'))?.projectName).toBe('destin'); // the old record is still there
    expect(w.decisions()).toMatch(/ERROR RECORD-REPAIR s13/);
  });

  it('a failed move into the right bucket leaves the copy where it was and writes no record', async () => {
    const w = makeWorld();
    const src = w.put(space(w, 'Frag', 'sm'), msgs(w, 'u1'));
    const target = space(w, w.bucket, 'sm');
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
      if (String(b) === target) throw new Error('disk full');
      return real(a, b);
    });
    expect(await run(w)).toEqual([{ sessionId: 'sm', homeFolder: w.P, kind: 'rename-failed', paths: [src] }]);
    expect(fs.existsSync(src)).toBe(true);
    expect(await w.store.get('claude', 'sm')).toBeNull();
    expect(w.decisions()).toMatch(/ERROR sm/);
  });
});

describe('the launch-time repair run', () => {
  const run = (w: World, extra: Record<string, unknown> = {}) => runSlugRepair({ ...w.opts, stateFile: w.stateFile, ...extra });
  const fork = (w: World, id: string) => {
    const wrong = w.put(path.join(w.homeSlugDir, `${id}.jsonl`), msgs(w, 'u1', 'uA'));
    const correct = w.put(path.join(w.correctDir, `${id}.jsonl`), msgs(w, 'u1', 'uB'));
    return { wrong, correct };
  };

  it('repairs the space bucket before retiring the orphan folder that fed it', async () => {
    const w = makeWorld();
    const orphanCopy = w.put(path.join(w.orphanDir, 's6.jsonl'), msgs(w, 'u1'));
    w.put(path.join(w.correctDir, 's6.jsonl'), msgs(w, 'u1', 'u2'));
    w.put(path.join(w.lane, 'Change', 's6.jsonl'), msgs(w, 'u1'));
    await run(w);
    expect(fs.existsSync(path.join(w.lane, w.bucket, 's6.jsonl'))).toBe(true);
    expect(fs.existsSync(w.orphanDir)).toBe(false);
    expect(w.read(w.quarantined(orphanCopy))).toBe(msgs(w, 'u1')); // quarantined, not deleted
  });

  it('counts a still-open chat once per launch, flags it on the third, and forgets it once it is quiet', async () => {
    const w = makeWorld();
    // Open in BOTH the home folder (first stage) and an orphan folder (last stage): still one launch.
    const home = w.put(path.join(w.homeSlugDir, 'live1.jsonl'), msgs(w, 'u1'), true);
    const orphan = w.put(path.join(w.orphanDir, 'live1.jsonl'), msgs(w, 'u1'), true);
    const warn = vi.spyOn(logger, 'log');
    await run(w);
    expect(w.state().deferred.live1).toBe(1);
    await run(w);
    expect(w.state().deferred.live1).toBe(2);
    expect(w.decisions()).not.toMatch(/ATTENTION deferred/);
    await run(w);
    expect(w.state().deferred.live1).toBe(3);
    expect(w.decisions()).toMatch(/ATTENTION deferred live1/);
    expect(warn).toHaveBeenCalledWith('WARN', 'SlugRepair', expect.any(String), expect.objectContaining({ sessionId: 'live1' }));
    for (const f of [home, orphan]) fs.utimesSync(f, new Date(Date.now() - 3.6e6), new Date(Date.now() - 3.6e6));
    await run(w);
    expect(w.state().deferred.live1).toBeUndefined();
  });

  it('writes a notice on a diverged chat only when the chat has no note of its own', async () => {
    const w = makeWorld();
    fork(w, 'sF'); fork(w, 'sN');
    await w.record('sF', w.bucket, w.P); await w.record('sN', w.bucket, w.P);
    await w.store.setNote('claude', 'sN', 'my own words');
    await run(w);
    expect((await w.store.get('claude', 'sF'))?.note).toMatch(/diverged/);
    expect((await w.store.get('claude', 'sN'))?.note).toBe('my own words');
  });

  it('does nothing while the conversation store is not up, or when no folders are known', async () => {
    const w = makeWorld();
    const wrong = w.put(path.join(w.homeSlugDir, 's.jsonl'), msgs(w, 'u1'));
    await run(w, { store: null });
    await run(w, { knownFolders: [] });
    expect(fs.existsSync(wrong)).toBe(true);
    expect(fs.existsSync(w.stateFile)).toBe(false);
  });

  it('a failing store never costs the held-fork record: setNote and upsert errors are survived', async () => {
    const w = makeWorld();
    const { wrong, correct } = fork(w, 'sG');
    w.put(path.join(w.correctDir, 'sH.jsonl'), msgs(w, 'u1'));
    await w.record('sH', 'destin', w.home);
    const flaky = { ...w.store,
      setNote: async () => { throw new Error('lock timeout'); },
      upsert: async (p: Parameters<typeof w.store.upsert>[0]) => { if (p.id === 'sH') throw new Error('lock timeout'); return w.store.upsert(p); } };
    await expect(run(w, { store: flaky })).resolves.toBeUndefined();
    expect(w.state().surfacedForks).toEqual([{ id: 'sG', paths: [wrong, correct] }]);
    expect((await w.store.get('claude', 'sH'))?.projectName).toBe('destin'); // not repaired
    expect(w.decisions()).toMatch(/ERROR RECORD-REPAIR sH/);
  });

  it.each([
    ['repairHomeForks', '6.1'],
    ['repairRecordsAndSpace', '6.2'],
    ['repairOrphanDirs', '6.3'],
  ] as const)('a crash in stage %s does not lose what the other stages did', async (stage, label) => {
    const w = makeWorld();
    const { wrong, correct } = fork(w, 'sI');                          // surfaced by the first stage
    w.put(path.join(w.correctDir, 'sR.jsonl'), msgs(w, 'u1'));          // record fixed by the second
    await w.record('sR', 'destin', w.home);
    const orphanOnly = w.put(path.join(w.orphanDir, 'sO.jsonl'), msgs(w, 'u1')); // promoted by the third
    const log = vi.spyOn(logger, 'log');

    await expect(run(w, { stages: { [stage]: () => { throw new Error('projectsDir became unreadable'); } } })).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledWith('ERROR', 'SlugRepair', expect.any(String), expect.objectContaining({ stage: expect.stringContaining(label), error: expect.stringContaining('unreadable') }));
    expect(w.decisions()).toMatch(new RegExp(`ERROR stage ${label.replace('.', '\\.')}`));
    expect(w.state().surfacedForks).toEqual(stage === 'repairHomeForks' ? [] : [{ id: 'sI', paths: [wrong, correct] }]);
    expect((await w.store.get('claude', 'sR'))?.projectName).toBe(stage === 'repairRecordsAndSpace' ? 'destin' : w.bucket);
    expect(fs.existsSync(orphanOnly)).toBe(stage === 'repairOrphanDirs');
    if (stage !== 'repairOrphanDirs') expect(log).toHaveBeenCalledWith('INFO', 'SlugRepair', expect.any(String), expect.anything());
  });

  describe('a diverged chat stays held across launches', () => {
    // [title, what happens before the next launch, extra run options, still held?]
    const Q = (w: World) => path.join(w.home, 'Other Folder');
    const cases: Array<[string, (w: World, f: { wrong: string }) => void, (w: World) => Record<string, unknown>, boolean]> = [
      ['unchanged: held, and not snapshotted again', () => {}, () => ({}), true],
      // WHY: a folder dropping out of the list (or a read failing) must not release the hold; the sweeps would then overwrite the smaller copy.
      ['the scan could not reach it: still held', () => {}, w => ({ knownFolders: [Q(w)] }), true],
      ['the user removed one copy: released', (_w, f) => fs.unlinkSync(f.wrong), () => ({}), false],
      ['the copies converge into subset and superset: released', (w, f) => w.put(f.wrong, msgs(w, 'u1')), () => ({}), false],
    ];
    it.each(cases)('%s', async (_t, change, extra, held) => {
      const w = makeWorld();
      const f = fork(w, 'fh');
      fs.mkdirSync(Q(w), { recursive: true });
      await run(w);
      expect(w.state().surfacedForks).toEqual([{ id: 'fh', paths: [f.wrong, f.correct] }]);
      const snapshots = w.filesUnder(w.quarantine.dir).length;
      expect(snapshots).toBe(3); // two snapshots + the decisions log

      change(w, f);
      await run(w, extra(w));

      expect(w.state().surfacedForks).toEqual(held ? [{ id: 'fh', paths: [f.wrong, f.correct] }] : []);
      if (held) expect(w.filesUnder(w.quarantine.dir)).toHaveLength(snapshots);
      if (_t.startsWith('unchanged')) expect(w.decisions()).toMatch(/SKIP-SNAPSHOT fork fh/);
      if (_t.startsWith('the copies')) expect(fs.existsSync(f.wrong)).toBe(false); // the stray was quarantined
    });
  });

  describe('which folders count as saved when none are passed in', () => {
    const seed = (w: World) => {
      const wrong = w.put(path.join(w.homeSlugDir, 's1.jsonl'), line('u1', w.P));
      const base = { projectsDir: w.projectsDir, homeDir: w.home, store: w.store, spaceRoot: w.spaceRoot, stateFile: w.stateFile, quarantine: w.quarantine };
      return { wrong, base };
    };
    it.each([
      ['a managed project that was never saved', { managed: true, saved: false }, true],
      ['a saved folder that is not a managed project', { managed: false, saved: true }, true],
      ['a saved folder when the managed list cannot be read', { managed: false, saved: true, managedThrows: true }, true],
      ['a managed project when the saved list cannot be read', { managed: true, saved: false, savedThrows: true }, true],
      ['nothing at all (the run is a no-op)', { managed: false, saved: false }, false],
    ])('%s', async (_t, cfg, repaired) => {
      const w = makeWorld();
      const { wrong, base } = seed(w);
      known.managed = cfg.managed ? [{ name: w.bucket, path: w.P }] : [];
      known.saved = cfg.saved ? [{ path: w.P }] : [];
      known.managedThrows = !!(cfg as { managedThrows?: boolean }).managedThrows;
      known.savedThrows = !!(cfg as { savedThrows?: boolean }).savedThrows;
      await runSlugRepair(base);
      expect(fs.existsSync(wrong)).toBe(!repaired);
      expect(fs.existsSync(path.join(w.correctDir, 's1.jsonl'))).toBe(repaired);
    });
  });

  describe('remembering first folders between launches', () => {
    const launch = (w: World) => runSlugRepair({ projectsDir: w.projectsDir, homeDir: w.home, store: createConversationStore(w.spaceRoot), spaceRoot: w.spaceRoot, stateFile: w.stateFile, quarantine: new Quarantine(w.home) });
    it('a second launch opens only the transcript that changed', async () => {
      const w = makeWorld();
      known.managed = [{ name: w.bucket, path: w.P }];
      const files = ['a', 'b', 'c'].map(n => w.put(path.join(w.correctDir, `${n}.jsonl`), line(`u-${n}`, w.P)));
      const open = vi.spyOn(fs.promises, 'open');
      const opened = (f: string) => open.mock.calls.filter(([p]) => String(p) === f).length;
      await launch(w);
      expect(files.every(f => opened(f) >= 1)).toBe(true); // non-vacuous: the first launch read them all
      open.mockClear();
      fs.appendFileSync(files[1], line('u-b2', w.P));
      await launch(w);
      expect([opened(files[0]), opened(files[2])]).toEqual([0, 0]);
      expect(opened(files[1])).toBeGreaterThanOrEqual(1);
    });

    it('remembers "no usable folder" (a Windows-made chat on Linux) but never a failed read', async () => {
      // POSIX only, and not as root (chmod 000 does not stop root from reading).
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const w = makeWorld();
      known.managed = [{ name: w.bucket, path: w.P }];
      const foreign = w.put(path.join(w.correctDir, 'win.jsonl'), line('u-w', 'C:\\Users\\x\\proj'));
      const locked = w.put(path.join(w.correctDir, 'locked.jsonl'), line('u-l', w.P));
      fs.chmodSync(locked, 0o000);
      const open = vi.spyOn(fs.promises, 'open');
      const opened = (f: string) => open.mock.calls.filter(([p]) => String(p) === f).length;
      try {
        await launch(w);
        expect(opened(foreign)).toBeGreaterThanOrEqual(1);
        expect(opened(locked)).toBeGreaterThanOrEqual(1);
        open.mockClear();
        fs.chmodSync(locked, 0o644);
        await launch(w);
        expect(opened(foreign)).toBe(0);                  // "no usable folder" was remembered
        expect(opened(locked)).toBeGreaterThanOrEqual(1); // the failed read was not
      } finally { fs.chmodSync(locked, 0o644); }
    });
  });
});
