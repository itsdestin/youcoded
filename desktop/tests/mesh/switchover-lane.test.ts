// The interim GitHub lane, engine side: the push gate, the branch name, the status, and the one-time restore (add only, prefix rule).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AMBER_AFTER_MS, backupBranch, chatsOverUploadCap, laneStatus, mayPush, newBackupId, runRestore } from '../../src/main/mesh/switchover/lane';
import { flagsFor, type Phase } from '../../src/main/mesh/switchover/machine';
import { importSinkFromReplicator, mineByChatFromReplicator } from '../../src/main/mesh/switchover/import';
import { ChatFeed } from '../../src/main/mesh/chat-feed';
import { ccChat, homeIn, putCc, putMirror, snapshot } from './switchover-kit';
import { repWorld } from './replicator-world';
import { tmp } from './helpers';

let W: Awaited<ReturnType<typeof repWorld>>;
afterEach(async () => { await W?.stopAll?.(); });

describe('policy', () => {
  it('a push needs the lane running AND a repository known to be private; unknown is a refusal', () => {
    const phases: Phase[] = ['old', 'finishing-old', 'old-stopped', 'importing', 'mesh', 'rolling-back', 'rolled-back'];
    for (const p of phases) for (const v of ['private', 'public', 'unknown'] as const) {
      const r = mayPush(flagsFor(p), v);
      expect(r.allow, `${p}/${v}`).toBe(flagsFor(p).backupLane && v === 'private');
    }
    expect(mayPush(flagsFor('mesh'), 'public')).toEqual({ allow: false, why: 'repository-public' });
    expect(mayPush(flagsFor('mesh'), 'unknown')).toEqual({ allow: false, why: 'repository-visibility-unknown' });
    expect(mayPush(flagsFor('old'), 'private')).toEqual({ allow: false, why: 'lane-not-running' });
  });
  it('the branch carries a random id (not a device id), and only a well-formed id is accepted', () => {
    const a = newBackupId(); const b = newBackupId();
    expect(a).toMatch(/^[0-9a-f]{32}$/); expect(a).not.toBe(b);
    expect(backupBranch(a)).toBe(`mesh-backup/${a}`);
    for (const bad of ['', 'Laptop', '../main', a.toUpperCase(), a + '0']) expect(() => backupBranch(bad)).toThrow();
  });
  it('the status is amber after 48 hours since the last SUCCESSFUL upload, and "never" before the first', () => {
    expect(laneStatus(null, 5)).toEqual({ state: 'never', lastOkMs: null });
    expect(laneStatus(1_000, 1_000 + AMBER_AFTER_MS).state).toBe('ok');
    expect(laneStatus(1_000, 1_001 + AMBER_AFTER_MS).state).toBe('amber');
  });
  it('lists chats over the upload cap by id only', async () => {
    const h = homeIn(tmp('lane-')); const f = putCc(h, 'big', ccChat('b', 2)); putCc(h, 'small', ccChat('s', 1));
    expect(await chatsOverUploadCap([{ runtime: 'claude-code', dir: h.folders.claudeProjectsDir! }], fs.statSync(f).size - 1)).toEqual(['claude-code:big']);
    expect(await chatsOverUploadCap([{ runtime: 'claude-code', dir: path.join(h.home, 'nope') }])).toEqual([]);
  });
});

describe('the one-time restore', () => {
  it('on a device with no chats: main and a backup branch are combined by the prefix rule (longer stands, different kept as versions), counted, and a rerun changes nothing', async () => {
    W = await repWorld(['A'], { bound: true }); const A = W.devs.A;
    const h = homeIn(tmp('restore-home-'));
    const base = ccChat('x', 2); const longer = [...base, ...ccChat('x-more', 1)];
    const main = homeIn(tmp('gh-main-')); const bk = homeIn(tmp('gh-bk-'));
    putMirror(main, 'same-prefix', base); putMirror(bk, 'same-prefix', longer);                       // the branch holds more: the longer stands
    putMirror(main, 'split', [...base, ...ccChat('on-main', 1)]); putMirror(bk, 'split', [...base, ...ccChat('on-branch', 1)]);   // both changed: both kept
    putMirror(main, 'only-main', ccChat('om', 1));
    const sink = importSinkFromReplicator({ rep: A.rep, store: A.store, setId: W.setId, self: A.id.deviceId });
    const o = { sink, chatRoots: [{ runtime: 'claude-code' as const, dir: h.folders.claudeProjectsDir! }], markerDir: tmp('restore-marker-'), mineByChat: mineByChatFromReplicator({ rep: A.rep, store: A.store, self: A.id.deviceId }), trees: [{ label: 'main', conversationsDir: main.folders.oldSyncConversationsDir! }, { label: 'mesh-backup/' + 'a'.repeat(32), conversationsDir: bk.folders.oldSyncConversationsDir! }] };
    const before = snapshot(main.home) + snapshot(bk.home);
    const r = await runRestore(o);
    expect(r.complete).toBe(true); expect(r.notOnDevice).toBe(3);
    const versions = async (id: string): Promise<number[]> => { const v = []; for (const w of A.rep.versions()) if (A.rep.describe(w)?.chatId === id) v.push((await A.store.head(await A.rep.localId(w))).lines); return v.sort((a, b) => a - b); };
    expect(await versions('claude-code:same-prefix')).toEqual([longer.length]);                       // one chat, the longer copy
    expect((await versions('claude-code:split')).length).toBe(2);                                      // both histories kept
    expect(await versions('claude-code:only-main')).toEqual([5]);
    expect(r.keptAsVersion).toEqual(['claude-code:split']);
    // the GitHub checkouts are only read
    expect(snapshot(main.home) + snapshot(bk.home)).toBe(before);
    // again: nothing changes
    const again = await runRestore(o);
    expect(again.complete).toBe(true);
    expect(await versions('claude-code:same-prefix')).toEqual([longer.length]); expect((await versions('claude-code:split')).length).toBe(2);
  });

  it('on a device that already holds chat files, GitHub never overwrites or duplicates them: the chat feed and the restore agree on one version', async () => {
    W = await repWorld(['A'], { bound: true }); const A = W.devs.A;
    const h = homeIn(tmp('restore-home-')); const gh = homeIn(tmp('gh-main-'));
    const l = ccChat('held', 3);
    putCc(h, 'held', l.slice(0, 10)); putMirror(gh, 'held', l);                                        // the device has the start; GitHub has the rest
    const roots = [{ runtime: 'claude-code' as const, dir: h.folders.claudeProjectsDir! }];
    const feed = new ChatFeed({ dir: path.join(tmp('restore-feed-'), 'feed'), roots, setId: W.setId, self: A.id.deviceId, rep: A.rep as never, store: A.store, watch: false });
    await feed.poke();
    const sink = importSinkFromReplicator({ rep: A.rep, store: A.store, setId: W.setId, self: A.id.deviceId });
    const r = await runRestore({ sink, chatRoots: roots, markerDir: tmp('restore-marker-'), mineByChat: mineByChatFromReplicator({ rep: A.rep, store: A.store, self: A.id.deviceId }), trees: [{ label: 'main', conversationsDir: gh.folders.oldSyncConversationsDir! }] });
    expect(r.complete).toBe(true); expect(r.notOnDevice).toBe(0);
    const v = []; for (const w of A.rep.versions()) if (A.rep.describe(w)?.chatId === 'claude-code:held') v.push((await A.store.head(await A.rep.localId(w))).lines);
    expect(v).toEqual([l.length]);
  });
});
