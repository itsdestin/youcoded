// The interim GitHub lane, engine side: the push gate, the branch name, the status, and the one-time restore (add only, prefix rule).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AMBER_AFTER_MS, backupBranch, chatsOverUploadCap, laneStatus, mayPush, newBackupId, runRestore } from '../../src/main/mesh/switchover/lane';
import { importSinkFromReplicator, mineByChatFromReplicator } from '../../src/main/mesh/switchover/import';
import { execFileSync } from 'node:child_process';
import { fetchRestoreTrees, restoreFromGithub } from '../../src/main/mesh/switchover/restore-github';
import { ChatFeed } from '../../src/main/mesh/chat-feed';
import { ccChat, homeIn, putCc, putMirror, snapshot } from './switchover-kit';
import { repWorld } from './replicator-world';
import { tmp } from './helpers';

let W: Awaited<ReturnType<typeof repWorld>>;
afterEach(async () => { await W?.stopAll?.(); });

describe('policy', () => {
  it('a push needs a repository known to be private; public and unknown are refusals', () => {
    expect(mayPush('private')).toEqual({ allow: true });
    expect(mayPush('public')).toEqual({ allow: false, why: 'repository-public' });
    expect(mayPush('unknown')).toEqual({ allow: false, why: 'repository-visibility-unknown' });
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

describe('the one-time restore straight from GitHub (local bare repository, never the real GitHub)', () => {
  const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  const BR1 = `mesh-backup/${'a1'.repeat(16)}`; const BR2 = `mesh-backup/${'b2'.repeat(16)}`;
  /** main holds the old two-way sync's chats; two backup branches hold what two updated devices wrote after the switch; an unrelated branch must be ignored. */
  function githubWith(): { url: string; base: Buffer[]; newest: Buffer[] } {
    const dir = tmp('gh-remote-'); const bare = path.join(dir, 'remote.git'); const work = path.join(dir, 'work');
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', bare]); fs.mkdirSync(work);
    git(work, 'init', '-q', '--initial-branch=main');
    const base = ccChat('x', 2); const newest = [...base, ...ccChat('x-newer', 2)];
    const put = (id: string, lines: Buffer[]): void => { const f = path.join(work, 'Conversations', 'claude', 'transcripts', 'project', `${id}.jsonl`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.concat(lines)); };
    put('shared', base); put('only-main', ccChat('om', 1)); git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'main'); git(work, 'remote', 'add', 'origin', bare); git(work, 'push', '-q', 'origin', 'main');
    git(work, 'checkout', '-q', '-b', 'b1'); put('shared', newest); put('written-after-switch', ccChat('ws', 1)); git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'b1'); git(work, 'push', '-q', 'origin', `b1:refs/heads/${BR1}`);
    git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'b2'); put('second-device', ccChat('sd', 1)); git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'b2'); git(work, 'push', '-q', 'origin', `b2:refs/heads/${BR2}`);
    git(work, 'checkout', '-q', 'main'); git(work, 'checkout', '-q', '-b', 'stray'); put('not-a-backup', ccChat('na', 1)); git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 's'); git(work, 'push', '-q', 'origin', 'stray:refs/heads/someone-elses-branch');
    return { url: bare, base, newest };
  }

  it('reads main and every backup branch (and nothing else) and the newest copy of a chat wins', async () => {
    const gh = githubWith();
    const trees = await fetchRestoreTrees({ remoteUrl: gh.url, workDir: tmp('restore-work-') });
    expect(trees.map((t) => t.label)).toEqual(['main', BR1, BR2]);
    W = await repWorld(['A'], { bound: true }); const A = W.devs.A;
    const h = homeIn(tmp('restore-home-'));
    const sink = importSinkFromReplicator({ rep: A.rep, store: A.store, setId: W.setId, self: A.id.deviceId });
    const r = await runRestore({ sink, chatRoots: [{ runtime: 'claude-code', dir: h.folders.claudeProjectsDir! }], markerDir: tmp('restore-marker-'), mineByChat: mineByChatFromReplicator({ rep: A.rep, store: A.store, self: A.id.deviceId }), trees });
    expect(r.complete).toBe(true); expect(r.notOnDevice).toBe(4);         // shared, only-main, written-after-switch, second-device; the stray branch's chat is not read
    const versions = async (id: string): Promise<number[]> => { const v = []; for (const x of A.rep.versions()) if (A.rep.describe(x)?.chatId === id) v.push((await A.store.head(await A.rep.localId(x))).lines); return v.sort((a, b) => a - b); };
    expect(await versions('claude-code:shared')).toEqual([gh.newest.length]);   // main held the short copy; the backup branch held the newer one: ONE chat, the newer copy
    expect(await versions('claude-code:written-after-switch')).toEqual([5]);
    expect(await versions('claude-code:second-device')).toEqual([5]);
    expect(await versions('claude-code:only-main')).toEqual([5]);
    expect(await versions('claude-code:not-a-backup')).toEqual([]);
  });

  it('reading main alone would have missed the newest chat: the same restore with only main stops short', async () => {
    const gh = githubWith();
    const trees = (await fetchRestoreTrees({ remoteUrl: gh.url, workDir: tmp('restore-work-') })).filter((t) => t.label === 'main');
    W = await repWorld(['A'], { bound: true }); const A = W.devs.A;
    const sink = importSinkFromReplicator({ rep: A.rep, store: A.store, setId: W.setId, self: A.id.deviceId });
    await runRestore({ sink, chatRoots: [{ runtime: 'claude-code', dir: homeIn(tmp('restore-home-')).folders.claudeProjectsDir! }], markerDir: tmp('restore-marker-'), mineByChat: mineByChatFromReplicator({ rep: A.rep, store: A.store, self: A.id.deviceId }), trees });
    const lens: number[] = []; for (const x of A.rep.versions()) if (A.rep.describe(x)?.chatId === 'claude-code:shared') lens.push((await A.store.head(await A.rep.localId(x))).lines);
    expect(lens).toEqual([gh.base.length]);
  });

  it('an unreachable GitHub is an error, never "nothing to restore"', async () => {
    await expect(fetchRestoreTrees({ remoteUrl: path.join(tmp('nowhere-'), 'missing.git'), workDir: tmp('restore-work-') })).rejects.toThrow();
  });

  it('restoreFromGithub fetches, restores through the running pieces and removes its scratch folder', async () => {
    const gh = githubWith(); const work = tmp('restore-whole-');
    W = await repWorld(['A'], { bound: true }); const A = W.devs.A;
    const sink = importSinkFromReplicator({ rep: A.rep, store: A.store, setId: W.setId, self: A.id.deviceId });
    const r = await restoreFromGithub({ remoteUrl: gh.url, workDir: work, parts: { sink, chatRoots: [{ runtime: 'claude-code', dir: homeIn(tmp('restore-home-')).folders.claudeProjectsDir! }], markerDir: tmp('restore-marker-'), mineByChat: mineByChatFromReplicator({ rep: A.rep, store: A.store, self: A.id.deviceId }) } });
    expect(r.complete).toBe(true); expect(r.notOnDevice).toBe(4);
    expect(fs.existsSync(work)).toBe(false);
  });
});
