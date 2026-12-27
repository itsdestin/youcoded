// The git:* channels, both doors. A visiting phone may name one file at a time, never a private one: a folder's
// history would carry the private files inside it.
// Known-roots gate: every entry may only target a saved folder or an indexed project root.
import { IPC } from '../../shared/backend-contract';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { readFolders } from '../saved-folders';
import { listProjects } from '../artifacts/central-index';
import { gitFileStatus, gitFileReview, gitCommitFileDiff, gitStage, gitUnstage, gitCommit, gitDiscard, repoRootOfFile } from '../git/git-service';
import { watchGit, unwatchGit, dropGitSubscriber } from '../git/git-watcher';
import { resolveRepoRoot, invalidateRepoRootCache } from '../git/git-exec';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { isVisitor } from './file-gates';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import fs from 'fs';
import os from 'os';
import path from 'path';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');

const knownGitRoot = async (projectRoot: unknown): Promise<boolean> => {
  if (typeof projectRoot !== 'string' || projectRoot.length === 0) return false;
  const canon = canonicalize(projectRoot, null);
  const roots = [
    ...readFolders().map((f) => canonicalize(f.path, null)),
    ...(await listProjects(CLAUDE_DIR)).map((p) => canonicalize(p.path, null)),
  ];
  return roots.includes(canon);
};
const gitGate = async <T extends object>(projectRoot: unknown, blocked: T, run: () => Promise<T>): Promise<T> => {
  if (!(await knownGitRoot(projectRoot))) return blocked;
  return run();
};

/** Commits and checkouts can create or retarget repos, so drop the root cache, then tell every screen.
 *  ipc-handlers.ts's git watcher calls this too. */
export function broadcastGitChanged(send: (channel: string, payload: unknown) => void, repoRoot: string): void {
  invalidateRepoRootCache();
  send(IPC.GIT_CHANGED, { repoRoot });
}
const announce = (ctx: MainChannelCtx, repoRoot: string) => broadcastGitChanged((channel, payload) => {
  if (ctx.remote) { ctx.broadcast?.(channel, payload); return; }
  ctx.desktop?.sendToWindows(channel, payload);
  ctx.desktop?.sendToPhones({ type: channel, payload });
}, repoRoot);

/** The phone gate for every entry that names a file. */
const refusePrivateFile = async (p: { projectRoot?: unknown; relPath?: unknown; prevPath?: unknown } | undefined): Promise<{ ok: false; error: string } | undefined> => {
  if (typeof p?.projectRoot !== 'string') return undefined; // the folder gate answers
  const root = p.projectRoot;
  const named = [p.relPath, p.prevPath].filter((v) => v !== undefined);
  if (named.some((v) => typeof v !== 'string' || v.length === 0)) return { ok: false, error: 'bad-request' };
  const files = named.map((v) => path.resolve(root, v as string));
  for (const file of files) {
    const st = await fs.promises.stat(file).catch(() => null); // benign: a deleted file still has Git changes to show
    if (st?.isDirectory()) return { ok: false, error: 'bad-request' };
  }
  return (await isPhoneDeniedFile(...files)) ? { ok: false, error: KEPT_ON_COMPUTER } : undefined;
};

const mutating = async (ctx: MainChannelCtx, projectRoot: string, run: () => Promise<{ ok: boolean; error?: string }>) =>
  gitGate<{ ok: boolean; error?: string }>(projectRoot, { ok: false, error: 'unknown-project-root' }, async () => {
    const result = await run();
    if (result.ok) {
      const repoRoot = await resolveRepoRoot(projectRoot);
      if (repoRoot) announce(ctx, repoRoot);
    }
    return result;
  });

// With no file named, the project's own repo.
const watchedRepo = (projectRoot: string, relPath: unknown) =>
  (typeof relPath === 'string' && relPath ? repoRootOfFile(projectRoot, relPath) : resolveRepoRoot(projectRoot));

const askedAs = (projectRoot: string, relPath: unknown) => `${projectRoot}\0${typeof relPath === 'string' ? relPath : ''}`;

// A closed renderer never sends unwatch: drop its refs on destroy, one listener per webContents.
const gitWatchedSenders = new Set<number>();

export const gitChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.GIT_FILE_STATUS, kind: 'handle', remoteGuard: refusePrivateFile,
    handler: ({ projectRoot, relPath }) =>
      gitGate(projectRoot, { ok: false, error: 'unknown-project-root', isRepo: false, branch: null, counts: null, hasHistory: false, staged: false, conflicted: false } as Awaited<ReturnType<typeof gitFileStatus>>,
        () => gitFileStatus(projectRoot, relPath)),
  }),
  defineChannel({
    name: IPC.GIT_FILE_REVIEW, kind: 'handle', remoteGuard: refusePrivateFile,
    // The wire is one object; everything after the two named fields is the options bag (logSkip).
    handler: ({ projectRoot, relPath, ...opts }) =>
      gitGate(projectRoot, { ok: false, error: 'unknown-project-root', isRepo: false, branch: null, uncommitted: null, log: [], hasMore: false, stagedCount: 0, unmerged: [], mergeReady: false } as Awaited<ReturnType<typeof gitFileReview>>,
        () => gitFileReview(projectRoot, relPath, opts)),
  }),
  defineChannel({
    name: IPC.GIT_COMMIT_FILE_DIFF, kind: 'handle', remoteGuard: refusePrivateFile,
    handler: ({ projectRoot, sha, relPath, prevPath }, ctx) =>
      gitGate(projectRoot, { ok: false, error: 'unknown-project-root', hunks: [], binary: false } as Awaited<ReturnType<typeof gitCommitFileDiff>>,
        () => gitCommitFileDiff(projectRoot, sha, relPath, prevPath, { exactFile: isVisitor(ctx) })),
  }),
  defineChannel({ name: IPC.GIT_STAGE, kind: 'handle', remoteGuard: refusePrivateFile, handler: ({ projectRoot, relPath }, ctx) => mutating(ctx, projectRoot, () => gitStage(projectRoot, relPath)) }),
  defineChannel({ name: IPC.GIT_UNSTAGE, kind: 'handle', remoteGuard: refusePrivateFile, handler: ({ projectRoot, relPath }, ctx) => mutating(ctx, projectRoot, () => gitUnstage(projectRoot, relPath)) }),
  defineChannel({ name: IPC.GIT_COMMIT, kind: 'handle', remoteGuard: refusePrivateFile, handler: ({ projectRoot, message, relPath }, ctx) => mutating(ctx, projectRoot, () => gitCommit(projectRoot, message, relPath)) }),
  defineChannel({ name: IPC.GIT_DISCARD, kind: 'handle', remoteGuard: refusePrivateFile, handler: ({ projectRoot, relPath }, ctx) => mutating(ctx, projectRoot, () => gitDiscard(projectRoot, relPath)) }),
  defineChannel({
    name: IPC.GIT_WATCH, kind: 'handle',
    handler: ({ projectRoot, relPath }, ctx) =>
      gitGate<{ ok: boolean }>(projectRoot, { ok: false }, async () => {
        const repoRoot = await watchedRepo(projectRoot, relPath);
        if (!repoRoot) return { ok: false };
        // A phone's id is negative (never a window id) and dies with its socket.
        if (ctx.remote) return watchGit(repoRoot, ctx.remote.watchSubscriberId(), askedAs(projectRoot, relPath));
        const sender = ctx.sender;
        if (!sender) return { ok: false };
        if (!gitWatchedSenders.has(sender.id)) {
          gitWatchedSenders.add(sender.id);
          sender.once?.('destroyed', () => { gitWatchedSenders.delete(sender.id); dropGitSubscriber(sender.id); });
        }
        return watchGit(repoRoot, sender.id, askedAs(projectRoot, relPath));
      }),
  }),
  defineChannel({
    name: IPC.GIT_UNWATCH, kind: 'handle',
    handler: ({ projectRoot, relPath }, ctx) =>
      gitGate<{ ok: boolean }>(projectRoot, { ok: false }, async () => {
        const id = ctx.remote ? ctx.remote.currentWatchId() : ctx.sender?.id;
        if (id !== undefined) unwatchGit(askedAs(projectRoot, relPath), id);
        return { ok: true };
      }),
  }),
];
