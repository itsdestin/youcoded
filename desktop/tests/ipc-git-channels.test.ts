// Pins main/ipc/git.ts: every git:* channel refuses a folder that is not a saved folder or indexed project (so a renderer can't stage/commit/discard anywhere), refuses a phone private files, and mutations only announce git:changed on success.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  folders: [] as Array<{ path: string }>,
  projects: [] as Array<{ path: string }>,
  repoRoot: '/repo' as string | null,
  sendToWindows: vi.fn(),
  sendToPhones: vi.fn(),
}));

vi.mock('../src/main/saved-folders', async (orig) => ({ ...(await orig<object>()), readFolders: () => h.folders }));
vi.mock('../src/main/artifacts/central-index', async (orig) => ({ ...(await orig<object>()), listProjects: vi.fn(async () => h.projects) }));
vi.mock('../src/main/git/git-service', () => ({
  gitFileStatus: vi.fn(async () => ({ ok: true, isRepo: true })),
  gitFileReview: vi.fn(async () => ({ ok: true })),
  gitCommitFileDiff: vi.fn(async () => ({ ok: true })),
  gitStage: vi.fn(async () => ({ ok: true })),
  gitUnstage: vi.fn(async () => ({ ok: true })),
  gitCommit: vi.fn(async () => ({ ok: true })),
  gitDiscard: vi.fn(async () => ({ ok: true })),
  repoRootOfFile: vi.fn(async () => '/nested'),
}));
vi.mock('../src/main/git/git-watcher', () => ({
  watchGit: vi.fn(() => ({ ok: true })),
  unwatchGit: vi.fn(),
  dropGitSubscriber: vi.fn(),
}));
vi.mock('../src/main/git/git-exec', () => ({
  resolveRepoRoot: vi.fn(async () => h.repoRoot),
  invalidateRepoRootCache: vi.fn(),
}));

import { gitChannels, broadcastGitChanged } from '../src/main/ipc/git';
import * as svc from '../src/main/git/git-service';
import * as watcher from '../src/main/git/git-watcher';
import * as exec from '../src/main/git/git-exec';

const chan = (name: string): any => gitChannels.find((c) => c.name === name)!;
const ctx = (extra: any = {}): any => ({ desktop: { sendToWindows: h.sendToWindows, sendToPhones: h.sendToPhones }, ...extra });
const call = (name: string, payload: any, c: any = ctx()) => chan(name).handler(payload, c);

beforeEach(() => {
  vi.clearAllMocks();
  h.folders = [{ path: '/work/proj' }];
  h.projects = [{ path: '/indexed/app' }];
  h.repoRoot = '/repo';
});

describe('git channel table', () => {
  it('covers every git channel, all open to a phone, each file one behind the private-file gate', () => {
    expect(gitChannels.map((c) => c.name).sort()).toEqual([
      'git:commit', 'git:commit-file-diff', 'git:discard', 'git:file-review', 'git:file-status',
      'git:stage', 'git:unstage', 'git:unwatch', 'git:watch',
    ].sort());
    for (const c of gitChannels) {
      expect(c.desktopOnly || c.remoteAllowed === false, c.name).toBeFalsy();
      expect(!!c.remoteGuard, c.name).toBe(!/watch$/.test(c.name));
    }
  });
});

describe('known-roots gate', () => {
  it.each([undefined, null, '', 42, {}])('refuses a non-string/empty projectRoot (%s) without running git', async (bad) => {
    const r = await call('git:file-status', { projectRoot: bad, relPath: 'a' });
    expect(r).toMatchObject({ ok: false, error: 'unknown-project-root', isRepo: false });
    expect(svc.gitFileStatus).not.toHaveBeenCalled();
  });

  it('refuses a folder that is not saved or indexed, for every read and write channel', async () => {
    const payload = { projectRoot: '/etc', relPath: 'a', sha: 'abc', message: 'm' };
    expect(await call('git:file-review', payload)).toMatchObject({ ok: false, error: 'unknown-project-root', log: [] });
    expect(await call('git:commit-file-diff', payload)).toMatchObject({ ok: false, hunks: [], binary: false });
    for (const n of ['git:stage', 'git:unstage', 'git:commit', 'git:discard'])
      expect(await call(n, payload)).toEqual({ ok: false, error: 'unknown-project-root' });
    expect(await call('git:watch', payload)).toEqual({ ok: false });
    expect(await call('git:unwatch', payload)).toEqual({ ok: false });
    for (const f of [svc.gitFileReview, svc.gitCommitFileDiff, svc.gitStage, svc.gitUnstage, svc.gitCommit, svc.gitDiscard, watcher.watchGit, watcher.unwatchGit])
      expect(f).not.toHaveBeenCalled();
    expect(h.sendToWindows).not.toHaveBeenCalled();
  });

  it('accepts a saved folder and an indexed project, normalising slashes and trailing separators', async () => {
    await call('git:file-status', { projectRoot: '/work/proj/', relPath: 'a' });
    await call('git:file-status', { projectRoot: '/indexed/app', relPath: 'b' });
    expect(svc.gitFileStatus).toHaveBeenCalledTimes(2);
    expect(svc.gitFileStatus).toHaveBeenNthCalledWith(1, '/work/proj/', 'a');
  });

  it('does not accept a subfolder or a ../ escape of a known root', async () => {
    await call('git:stage', { projectRoot: '/work/proj/sub', relPath: 'a' }, ctx());
    await call('git:stage', { projectRoot: '/work/proj/../other', relPath: 'a' }, ctx());
    expect(svc.gitStage).not.toHaveBeenCalled();
  });
});

describe('read channels', () => {
  it('git:file-review passes the rest of the payload on as the options bag', async () => {
    await call('git:file-review', { projectRoot: '/work/proj', relPath: 'a.ts', logSkip: 20 });
    expect(svc.gitFileReview).toHaveBeenCalledWith('/work/proj', 'a.ts', { logSkip: 20 });
  });

  it('git:commit-file-diff forwards sha, relPath and prevPath', async () => {
    await call('git:commit-file-diff', { projectRoot: '/work/proj', sha: 's', relPath: 'new', prevPath: 'old' });
    expect(svc.gitCommitFileDiff).toHaveBeenCalledWith('/work/proj', 's', 'new', 'old', { exactFile: false });
  });
});

describe('mutating channels', () => {
  const table: Array<[string, any, any, any[]]> = [
    ['git:stage', { relPath: 'a' }, svc.gitStage, ['/work/proj', 'a']],
    ['git:unstage', { relPath: 'a' }, svc.gitUnstage, ['/work/proj', 'a']],
    ['git:discard', { relPath: 'a' }, svc.gitDiscard, ['/work/proj', 'a']],
    ['git:commit', { message: 'hi', relPath: 'a.ts' }, svc.gitCommit, ['/work/proj', 'hi', 'a.ts']],
  ];

  it.each(table)('%s runs, then announces git:changed with the resolved repo root and drops the root cache', async (name, extra, fn, args) => {
    const r = await call(name, { projectRoot: '/work/proj', ...extra });
    expect(r).toEqual({ ok: true });
    expect(fn).toHaveBeenCalledWith(...args);
    expect(exec.invalidateRepoRootCache).toHaveBeenCalled();
    expect(h.sendToWindows).toHaveBeenCalledWith('git:changed', { repoRoot: '/repo' });
    expect(h.sendToPhones).toHaveBeenCalledWith({ type: 'git:changed', payload: { repoRoot: '/repo' } });
  });

  it('returns a failure unchanged and announces nothing', async () => {
    (svc.gitCommit as any).mockResolvedValueOnce({ ok: false, error: 'nothing to commit' });
    const r = await call('git:commit', { projectRoot: '/work/proj', message: 'x' });
    expect(r).toEqual({ ok: false, error: 'nothing to commit' });
    expect(h.sendToWindows).not.toHaveBeenCalled();
  });

  it('succeeds quietly (no announcement) when no repo root resolves', async () => {
    h.repoRoot = null;
    expect(await call('git:stage', { projectRoot: '/work/proj', relPath: 'a' })).toEqual({ ok: true });
    expect(h.sendToWindows).not.toHaveBeenCalled();
  });

  it('does not throw when the door has no desktop services', async () => {
    expect(await call('git:stage', { projectRoot: '/work/proj', relPath: 'a' }, { desktop: undefined })).toEqual({ ok: true });
  });
});

describe('broadcastGitChanged', () => {
  it('drops the repo-root cache before telling the windows', () => {
    const order: string[] = [];
    (exec.invalidateRepoRootCache as any).mockImplementationOnce(() => order.push('invalidate'));
    broadcastGitChanged(() => order.push('send'), '/r');
    expect(order).toEqual(['invalidate', 'send']);
  });
});

describe('git:watch / git:unwatch', () => {
  const mkSender = (id: number) => {
    const handlers: Record<string, () => void> = {};
    return { id, once: vi.fn((ev: string, fn: () => void) => { handlers[ev] = fn; }), handlers };
  };

  it('refuses when there is no sender or no repo', async () => {
    expect(await call('git:watch', { projectRoot: '/work/proj' }, ctx())).toEqual({ ok: false });
    h.repoRoot = null;
    expect(await call('git:watch', { projectRoot: '/work/proj' }, ctx({ sender: mkSender(1) }))).toEqual({ ok: false });
    expect(watcher.watchGit).not.toHaveBeenCalled();
  });

  it('watches under the sender id and registers one destroyed listener per sender, which drops its subscriptions', async () => {
    const s = mkSender(7001);
    await call('git:watch', { projectRoot: '/work/proj' }, ctx({ sender: s }));
    await call('git:watch', { projectRoot: '/work/proj' }, ctx({ sender: s }));
    expect(watcher.watchGit).toHaveBeenCalledWith('/repo', 7001, '/work/proj\0');
    expect(s.once).toHaveBeenCalledTimes(1);
    s.handlers.destroyed();
    expect(watcher.dropGitSubscriber).toHaveBeenCalledWith(7001);
    // After destruction a recycled id registers its listener afresh.
    const again = mkSender(7001);
    await call('git:watch', { projectRoot: '/work/proj' }, ctx({ sender: again }));
    expect(again.once).toHaveBeenCalledTimes(1);
  });

  it('watches and lets go of the repo the open file is in, which may be nested in the project', async () => {
    const file = { projectRoot: '/work/proj', relPath: 'inner/a.txt' };
    await call('git:watch', file, ctx({ sender: mkSender(8) }));
    await call('git:unwatch', file, ctx({ sender: mkSender(8) }));
    expect(watcher.watchGit).toHaveBeenCalledWith('/nested', 8, '/work/proj\0inner/a.txt');
    expect(watcher.unwatchGit).toHaveBeenCalledWith('/work/proj\0inner/a.txt', 8); // even if that repo is gone by now
  });

  it('a reloaded page leaves no watch behind', async () => {
    const on = vi.fn();
    await call('git:watch', { projectRoot: '/work/proj' }, ctx({ sender: { ...mkSender(9), on } }));
    on.mock.calls.find(([ev]) => ev === 'did-start-navigation')![1]({ isMainFrame: true, isSameDocument: false });
    expect(watcher.dropGitSubscriber).toHaveBeenCalledWith(9);
  });

  it('unwatch always answers ok for a known root, and only unwatches with a sender', async () => {
    expect(await call('git:unwatch', { projectRoot: '/work/proj' }, ctx({ sender: mkSender(3) }))).toEqual({ ok: true });
    expect(watcher.unwatchGit).toHaveBeenCalledWith('/work/proj\0', 3);
    vi.clearAllMocks();
    expect(await call('git:unwatch', { projectRoot: '/work/proj' }, ctx())).toEqual({ ok: true });
    expect(watcher.unwatchGit).not.toHaveBeenCalled();
  });
});

describe('from a paired phone', () => {
  it('may not name a folder, whose private files would be staged or listed with it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-git-folder-'));
    try {
      fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'a.txt'), 'x');
      const guard = (relPath: string) => chan('git:stage').remoteGuard({ projectRoot: root, relPath }, { door: 'remote' });
      expect(await guard('src')).toEqual({ ok: false, error: 'bad-request' });
      expect(await guard('src/..')).toEqual({ ok: false, error: 'bad-request' });
      expect(await guard('a.txt')).toBeUndefined();
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const phone = (id = -4) => ({ door: 'remote', broadcast: vi.fn(), remote: { watchSubscriberId: () => id, currentWatchId: () => id } });

  it('refuses a private file by its present or its former name', async () => {
    const guard = (p: any) => chan('git:commit-file-diff').remoteGuard(p, phone());
    expect(await guard({ projectRoot: '/work/proj', sha: 's', relPath: '.ssh/id_rsa' })).toEqual({ ok: false, error: 'kept-on-computer' });
    expect(await guard({ projectRoot: '/work/proj', sha: 's', relPath: 'a.txt', prevPath: '.ssh/id_rsa' })).toEqual({ ok: false, error: 'kept-on-computer' });
    expect(await guard({ projectRoot: '/work/proj', sha: 's', relPath: 'a.txt' })).toBeUndefined();
  });

  it('asks for exactly one file, so a folder cannot show the private files inside it', async () => {
    await call('git:commit-file-diff', { projectRoot: '/work/proj', sha: 's', relPath: 'dir' }, phone());
    expect(svc.gitCommitFileDiff).toHaveBeenCalledWith('/work/proj', 's', 'dir', undefined, { exactFile: true });
  });

  it('tells every screen after a commit, and watches under its own id', async () => {
    const c = phone();
    await call('git:commit', { projectRoot: '/work/proj', message: 'm', relPath: 'a' }, c);
    expect(c.broadcast).toHaveBeenCalledWith('git:changed', { repoRoot: '/repo' });
    await call('git:watch', { projectRoot: '/work/proj' }, c);
    expect(watcher.watchGit).toHaveBeenCalledWith('/repo', -4, '/work/proj\0');
    await call('git:unwatch', { projectRoot: '/work/proj' }, c);
    expect(watcher.unwatchGit).toHaveBeenCalledWith('/work/proj\0', -4);
  });
});
