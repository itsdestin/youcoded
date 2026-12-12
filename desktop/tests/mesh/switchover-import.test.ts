// The one-time import, against the REAL replicator and store and the REAL chat feed (so "exactly once" is proved against the thing that would otherwise make a duplicate).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as reportModule from '../../src/main/report-failure';
import { ChatFeed } from '../../src/main/mesh/chat-feed';
import { feedNonce0, importOutcome, importSinkFromReplicator, mineByChatFromReplicator, planImport, runImport, type ImportOptions, type ImportSink } from '../../src/main/mesh/switchover/import';
import { scanChain } from '../../src/main/mesh/switchover/chainscan';
import { ccChat, homeIn, putCc, putMirror, write } from './switchover-kit';
import { repWorld } from './replicator-world';
import { tmp } from './helpers';

let W: Awaited<ReturnType<typeof repWorld>>;
afterEach(async () => { await W?.stopAll?.(); });

async function setup() {
  W = await repWorld(['A'], { bound: true });
  const A = W.devs.A;
  const h = homeIn(tmp('imp-home-'));
  const sink = importSinkFromReplicator({ rep: A.rep, store: A.store, setId: W.setId, self: A.id.deviceId });
  const markerDir = tmp('imp-marker-');
  const roots = { chatRoots: [{ runtime: 'claude-code' as const, dir: h.folders.claudeProjectsDir! }], oldSyncConversationsDir: h.folders.oldSyncConversationsDir };
  const opts = (over: Partial<ImportOptions> = {}): ImportOptions => ({ sink, roots, markerDir, mineByChat: mineByChatFromReplicator({ rep: A.rep, store: A.store, self: A.id.deviceId }), ...over });
  const feed = new ChatFeed({ dir: path.join(tmp('imp-feed-'), 'feed'), roots: roots.chatRoots, setId: W.setId, self: A.id.deviceId, rep: A.rep as never, store: A.store, watch: false });
  const versionsOf = async (chatId: string): Promise<Array<{ lines: number; hash: string }>> => {
    const out = [];
    for (const v of A.rep.versions()) if (A.rep.describe(v)?.chatId === chatId) { const h = await A.store.head(await A.rep.localId(v)); out.push({ lines: h.lines, hash: h.hash }); }
    return out;
  };
  return { A, h, sink, opts, feed, versionsOf, roots, markerDir };
}
const fp = (f: string, id: string) => scanChain(f, id);

describe('what the import takes in', () => {
  it('a chat only today\'s sync still holds (its original is gone) is copied whole, once, and survives a restart; a later feed adds nothing and makes no second version', async () => {
    const s = await setup(); const lines = ccChat('m', 3); const id = 'claude-code:only-mirror';
    const m = putMirror(s.h, 'only-mirror', lines);
    fs.appendFileSync(m, '{"type":"user","unfinished');                      // a torn last line is not copied (the feed's rule)
    const plan = await planImport(s.roots);
    expect(plan.items.map((i) => [i.chatId, i.kind])).toEqual([[id, 'mirror-only']]);
    const r1 = await runImport(s.opts());
    expect(r1).toMatchObject({ planned: 1, imported: 1, alreadyThere: 0, complete: true });
    const want = await fp(m, id);
    expect((await s.versionsOf(id))).toEqual([{ lines: lines.length, hash: want.hash }]);
    // restarted: a new run changes nothing and makes nothing
    await W.restart('A');
    const sink2 = importSinkFromReplicator({ rep: W.devs.A.rep, store: W.devs.A.store, setId: W.setId, self: W.devs.A.id.deviceId });
    const r2 = await runImport(s.opts({ sink: sink2, mineByChat: mineByChatFromReplicator({ rep: W.devs.A.rep, store: W.devs.A.store, self: W.devs.A.id.deviceId }) }));
    expect(r2).toMatchObject({ imported: 0, alreadyThere: 1, complete: true });
    const nowVersions = async (): Promise<unknown[]> => { const D = W.devs.A; const v = []; for (const w of D.rep.versions()) if (D.rep.describe(w)?.chatId === id) { const h = await D.store.head(await D.rep.localId(w)); v.push({ lines: h.lines, hash: h.hash }); } return v; };
    expect(await nowVersions()).toEqual([{ lines: lines.length, hash: want.hash }]);
    // the original comes back with the same bytes: the real feed finds the lines already there and adds neither lines nor a version
    write(path.join(s.h.folders.claudeProjectsDir!, '-synthetic-project', 'only-mirror.jsonl'), lines);
    const feed = new ChatFeed({ dir: path.join(tmp('imp-feed2-'), 'feed'), roots: s.roots.chatRoots, setId: W.setId, self: W.devs.A.id.deviceId, rep: W.devs.A.rep as never, store: W.devs.A.store, watch: false });
    await feed.poke();
    const v = []; for (const w of W.devs.A.rep.versions()) if (W.devs.A.rep.describe(w)?.chatId === id) { const h = await W.devs.A.store.head(await W.devs.A.rep.localId(w)); v.push({ lines: h.lines, hash: h.hash }); }
    expect(v).toEqual([{ lines: lines.length, hash: want.hash }]);
    expect(feed.status().faults).toEqual([]);
  });

  it('the original is a strict prefix of today\'s sync copy: the tail is added to the SAME version, in either order with the feed, and the feed stays quiet afterwards', async () => {
    for (const feedFirst of [true, false]) {
      const s = await setup(); const lines = ccChat('l', 3); const id = 'claude-code:longer';
      const orig = putCc(s.h, 'longer', lines.slice(0, 5)); const m = putMirror(s.h, 'longer', lines);
      expect((await planImport(s.roots)).items.map((i) => i.kind)).toEqual(['mirror-longer']);
      if (feedFirst) await s.feed.poke();
      const r = await runImport(s.opts({ batchBytes: 300 }));
      expect(r.complete).toBe(true);
      if (!feedFirst) await s.feed.poke();
      const v = await s.versionsOf(id);
      expect(v).toEqual([{ lines: lines.length, hash: (await fp(m, id)).hash }]);   // one version holding all of the mirror's lines
      // the original later becomes the full chat (the host writes the working file from the store): still one version
      fs.copyFileSync(m, orig); await s.feed.poke();
      expect(await s.versionsOf(id)).toEqual(v);
      expect(s.feed.status().faults).toEqual([]);
      await W.stopAll();
    }
  });

  it('original and mirror both changed: both are kept, the mirror as a clearly separate second version, and a rerun adds nothing', async () => {
    const s = await setup(); const base = ccChat('d', 2); const id = 'claude-code:differs';
    putCc(s.h, 'differs', [...base, ...ccChat('only-original', 1)]); putMirror(s.h, 'differs', [...base, ...ccChat('only-mirror', 1)]);
    expect((await planImport(s.roots)).items.map((i) => i.kind)).toEqual(['differs']);
    await s.feed.poke();
    const r = await runImport(s.opts());
    expect(r).toMatchObject({ imported: 1, complete: true, conflicts: [] });
    expect((await s.versionsOf(id)).length).toBe(2);
    await runImport(s.opts()); await s.feed.poke();
    expect((await s.versionsOf(id)).length).toBe(2);
  });

  it('identical copies, or a mirror that is only the start of the original, add nothing', async () => {
    const s = await setup(); const a = ccChat('s', 2);
    putCc(s.h, 'same', a); putMirror(s.h, 'same', a);
    putCc(s.h, 'file-longer', a); putMirror(s.h, 'file-longer', a.slice(0, 5));
    const plan = await planImport(s.roots);
    expect(plan.items).toEqual([]); expect(plan.nothingToAdd).toBe(2); expect(plan.fromOriginals).toBe(2);
    await s.feed.poke();
    const r = await runImport(s.opts());
    expect(r).toMatchObject({ planned: 0, complete: true });
    expect((await s.versionsOf('claude-code:same')).length).toBe(1);
  });

  it('a version whose first lines are NOT the mirror\'s is never appended to: the mirror is kept beside it as its own version, and a rerun adds nothing', async () => {
    const s = await setup(); const id = 'claude-code:clash'; const mirror = ccChat('mirror', 2);
    putMirror(s.h, 'clash', mirror);
    // the store already holds a different history under the feed's own version id for this chat (as if a different original had been copied earlier)
    const v = await s.sink.ensure(id, 'claude-code', feedNonce0(id));
    const other = ccChat('other', 1); await s.sink.append(v, other, await s.sink.head(v));
    const r = await runImport(s.opts());
    expect(r).toMatchObject({ keptAsVersion: [id], conflicts: [], imported: 1, complete: true });
    expect((await s.sink.head(v)).lines).toBe(other.length);                 // nothing was added to the other history
    expect((await s.versionsOf(id)).map((x) => x.lines).sort((a, b) => a - b)).toEqual([other.length, mirror.length].sort((a, b) => a - b));
    const again = await runImport(s.opts());
    expect(again).toMatchObject({ imported: 0, alreadyThere: 1, keptAsVersion: [id], complete: true });
    expect((await s.versionsOf(id)).length).toBe(2);
    expect((await importOutcome(s.opts())).ok).toBe(true);
  });
});

describe('exactly once, through kills', () => {
  it('a kill before or after every append of a many-batch import, then a restart: the chat ends up equal to the file, never duplicated', async () => {
    const lines = ccChat('k', 6); const id = 'claude-code:killed';
    // count the appends of an unkilled run first
    let total = 0;
    { const s = await setup(); putMirror(s.h, 'killed', lines); const counting: ImportSink = { ...s.sink, append: async (...a) => { total++; return s.sink.append(...a); } }; await runImport(s.opts({ sink: counting, batchBytes: 400 })); await W.stopAll(); }
    expect(total).toBeGreaterThan(4);
    for (let k = 0; k < total; k++) for (const after of [false, true]) {
      const s = await setup(); const m = putMirror(s.h, 'killed', lines); let n = 0;
      const killer: ImportSink = { ...s.sink, append: async (...a) => { const mine = n++; if (mine === k && !after) throw new Error('killed'); const r = await s.sink.append(...a); if (mine === k && after) throw new Error('killed'); return r; } };
      // the injected failure makes the import give up on that attempt (it reports "waiting"); a real kill would end the process, the restart below is the same
      const r1 = await runImport(s.opts({ sink: killer, batchBytes: 400 })).catch(() => null);
      if (r1) expect(r1.complete || r1.waiting.length > 0).toBe(true);
      const r2 = await runImport(s.opts({ batchBytes: 400 }));
      expect(r2.complete, `kill ${k}${after ? ' after' : ''}`).toBe(true);
      expect(await s.versionsOf(id), `kill ${k}${after ? ' after' : ''}`).toEqual([{ lines: lines.length, hash: (await fp(m, id)).hash }]);
      await W.stopAll();
    }
  }, 120_000);

  it('the progress note is never the truth: without it the import checks the store and does the same thing, and the claim callback runs once per chat while the note stands', async () => {
    const s = await setup(); putMirror(s.h, 'noted', ccChat('n', 2));
    const calls: string[] = [];
    const o = s.opts({ onChatImported: async (c) => { calls.push(c.chatId); } });
    await runImport(o); await runImport(o);
    expect(calls).toEqual(['claude-code:noted']);
    fs.rmSync(path.join(s.markerDir, 'import.json'));
    const r = await runImport(o);
    expect(r).toMatchObject({ imported: 0, alreadyThere: 1, complete: true });
    expect((await s.versionsOf('claude-code:noted')).length).toBe(1);
  });
});

describe('finishing: every chat that has an original file is in the store', () => {
  it('the import is not finished until the chat feed has copied the original files, and says which are waiting', async () => {
    const s = await setup(); const a = ccChat('f', 2);
    putCc(s.h, 'orig-only', a);
    const early = await runImport(s.opts());                                  // the feed has not looked yet
    expect(early.complete).toBe(false); expect(early.waiting).toEqual(['claude-code:orig-only']);
    const late = await runImport(s.opts({ drainFeed: () => s.feed.poke() }));
    expect(late.complete).toBe(true);
    expect((await s.versionsOf('claude-code:orig-only'))).toEqual([{ lines: a.length, hash: (await fp(path.join(s.h.folders.claudeProjectsDir!, '-synthetic-project', 'orig-only.jsonl'), 'claude-code:orig-only')).hash }]);
  });

  it('a chat that can never be copied does not keep the phase from finishing: after the limit it is named once and let go, and nothing is deleted', async () => {
    const s = await setup(); putCc(s.h, 'never', ccChat('n', 2));
    const spy = vi.spyOn(reportModule, 'reportFailure');
    const first = await runImport(s.opts({ abandonAfterMs: 60_000 }));            // the feed never copies it (no drainFeed): waiting, not yet let go
    expect(first.complete).toBe(false); expect(first.waiting).toEqual(['claude-code:never']);
    const later = await runImport(s.opts({ abandonAfterMs: 0 }));                  // past the limit
    expect(later).toMatchObject({ complete: true, waiting: [], abandoned: ['claude-code:never'] });
    await runImport(s.opts({ abandonAfterMs: 0 }));
    expect(spy.mock.calls.filter(([r]) => String((r as { where?: string }).where) === 'mesh.switchover.import' && String((r as { what: string }).what).includes('some chats'))).toHaveLength(1);
    expect(fs.existsSync(path.join(s.h.folders.claudeProjectsDir!, '-synthetic-project', 'never.jsonl'))).toBe(true);
  });

  it('a chat that exists as two files is copied whole by the feed (its second file as its own copy) and the import finishes with nothing let go', async () => {
    const s = await setup(); const a = ccChat('t', 2);
    putCc(s.h, 'twice', a);
    await s.feed.poke();                                                          // one file is in the store
    write(path.join(s.h.folders.claudeProjectsDir!, '-other-project', 'twice.jsonl'), ccChat('u', 3));   // a second file with other rows
    const r = await runImport(s.opts({ abandonAfterMs: 60_000, drainFeed: () => s.feed.poke() }));
    expect(r).toMatchObject({ complete: true, waiting: [], abandoned: [] });
    expect((await s.versionsOf('claude-code:twice')).map((v) => v.lines).sort((x, y) => x - y)).toEqual([a.length, ccChat('u', 3).length].sort((x, y) => x - y));
  });

  it('a chat only today\'s sync holds that fails to copy again and again is never let go: the phase stays open, each change of the count is named, and nothing is called finished', async () => {
    const s = await setup(); putMirror(s.h, 'stuck', ccChat('s', 2));
    const spy = vi.spyOn(reportModule, 'reportFailure');
    const failing = { ...s.sink, append: async () => { throw new Error('disk said no'); } } as typeof s.sink;
    for (let i = 0; i < 3; i++) {
      const r = await runImport(s.opts({ sink: failing, abandonAfterMs: 0 }));       // a limit of zero would let a feed chat go at once; this one is not the feed's
      expect(r).toMatchObject({ complete: false, abandoned: [] });
      expect(r.waiting).toEqual(['claude-code:stuck']);
    }
    const named = spy.mock.calls.filter(([r]) => String((r as { what: string }).what).startsWith("copy 1 chat from today's sync"));
    expect(named, 'named once for the count of 1, not once per retry').toHaveLength(1);
    const ok = await runImport(s.opts({ abandonAfterMs: 0 }));                       // when the copy works it finishes
    expect(ok).toMatchObject({ complete: true, imported: 1 });
  });

  it('time the app was closed does not count towards the limit: only running time does', async () => {
    const s = await setup(); putCc(s.h, 'slow', ccChat('w', 2));
    await runImport(s.opts({ abandonAfterMs: 60_000 }));                              // seen uncopied now
    // a saved note from before a long closed period (the old way kept a wall-clock time here) must not let the chat go
    const note = path.join(s.markerDir, 'import.json'); const m = JSON.parse(fs.readFileSync(note, 'utf8')); m.since = { 'claude-code:slow': Date.now() - 3 * 3_600_000 }; fs.writeFileSync(note, JSON.stringify(m));
    const r = await runImport(s.opts({ abandonAfterMs: 60_000 }));
    expect(r).toMatchObject({ complete: false, abandoned: [] });
  });

  it('never writes to, creates in, or changes anything in the chat folders or today\'s sync folders', async () => {
    const s = await setup(); putCc(s.h, 'x', ccChat('x', 2)); putMirror(s.h, 'x', ccChat('x', 2)); putMirror(s.h, 'y', ccChat('y', 1));
    const { snapshot } = await import('./switchover-kit');
    const before = snapshot(s.h.home);
    await runImport(s.opts({ drainFeed: () => s.feed.poke() }));
    expect(snapshot(s.h.home)).toBe(before);
  });
});

describe('chat files the feed names differently or never reads', () => {
  // The live-run-11 shape: a profile that never used GitHub sync (nothing in today's sync copy), whose chat folder holds transcripts that a takeover placed with a fresh session id, plus a chat set aside by "Continue in a new chat".
  it('a placed transcript is found under the chat the feed copied it as, and a frozen chat is not waited for: the phase finishes at once, with no plan items', async () => {
    const s = await setup();
    const placed = ccChat('p', 3); const frozen = ccChat('f', 2); const older = ccChat('o', 1);
    putCc(s.h, 'fresh-session-id', placed); putCc(s.h, 'frozen-chat', frozen); putCc(s.h, 'orig-chat', older);
    const placedFile = path.join(s.h.folders.claudeProjectsDir!, '-synthetic-project', 'fresh-session-id.jsonl');
    const origFile = path.join(s.h.folders.claudeProjectsDir!, '-synthetic-project', 'orig-chat.jsonl');
    // the feed's own view: the placed file belongs to chat "orig-chat", whose bound file it is; "frozen-chat" is set aside
    const view = { chatOf: (f: string) => (f === placedFile ? 'claude-code:orig-chat' : null), fileFor: (c: string) => (c === 'claude-code:orig-chat' ? placedFile : null), isFrozen: (c: string) => c === 'claude-code:frozen-chat' };
    const feed = new ChatFeed({ dir: path.join(tmp('imp-feed3-'), 'feed'), roots: s.roots.chatRoots, setId: W.setId, self: s.A.id.deviceId, rep: s.A.rep as never, store: s.A.store, watch: false, binding: { chatOf: view.chatOf, fileFor: view.fileFor }, isFrozen: view.isFrozen });
    await feed.poke();
    expect(await s.versionsOf('claude-code:orig-chat')).toHaveLength(1);                 // copied under the ORIGINAL chat's id
    expect(await s.versionsOf('claude-code:fresh-session-id')).toHaveLength(0);          // nothing under the file's own name
    expect(fs.existsSync(origFile)).toBe(true);
    const without = await runImport(s.opts());                                           // looking by file name only: the old, stuck behaviour
    expect(without.complete).toBe(false);
    const withView = await runImport(s.opts({ feedView: view }));
    expect(withView).toMatchObject({ planned: 0, waiting: [], complete: true });
  });
});
