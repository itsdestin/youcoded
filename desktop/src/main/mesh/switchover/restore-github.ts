// RESTORE FROM GITHUB on a fresh device (DECISIONS section 8: "keep GitHub's one-time restore to a new device working"). After the switch, GitHub holds the old two-way `main` AND one
// `mesh-backup/<id>` branch per device that updated. Reading `main` alone would look complete and miss every chat written after the switch, so this reads `main` plus every backup branch,
// checks each out as a folder shaped like the Personal repository's `Conversations/`, and hands them all to `runRestore` (lane.ts: add only, the longer copy stands, different copies kept as versions).
//
// The git work is here (a bare scratch repository in a temp folder; the person's files and the sync repository are never touched). A failure to reach GitHub is thrown, never answered as "nothing to restore".
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { execFileViaRunner } from '../../proc-runner/proc-runner';
import { credentialedGitInvocation, SAFE_GIT_OVERRIDES } from '../../sync-spaces/git-transport';
import { cloudSyncAllowed, isBackupBranch } from '../../sync-spaces/backup-lane';
import { runRestore } from './lane';
import type { ImportOptions } from './import';
import { type MeshChatKind } from '../../../shared/mesh-chat-kind';

// WHY the runner (card #377): a restore starts a dozen git programs; none of them should start inside the main process, which draws the window
const run = execFileViaRunner;
interface Tree { label: string; conversationsDir: string }

async function git(gitDir: string, args: string[], token: string | null, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const inv = credentialedGitInvocation([...SAFE_GIT_OVERRIDES, '--git-dir', gitDir, ...args], { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }, token);
  const { stdout } = await run('git', inv.args, { env: inv.env, maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000 });
  return stdout;
}

/** Fetch `main` and every `mesh-backup/<id>` branch of `remoteUrl` and check out each one's `Conversations/` under `workDir`. `main` comes first (older), then the backup branches. Throws when GitHub cannot be reached. */
export async function fetchRestoreTrees(o: { remoteUrl: string; workDir: string; token?: string | null }): Promise<Tree[]> {
  if (o.remoteUrl.startsWith('-')) throw new Error('not a repository address');
  const token = o.token ?? null;
  const repo = path.join(o.workDir, 'repo.git');
  await fsp.mkdir(o.workDir, { recursive: true });
  await run('git', ['init', '--bare', '-q', repo]);
  const heads = (await git(repo, ['ls-remote', '--heads', o.remoteUrl], token)).split('\n').map((l) => l.trim().split(/\s+/)[1] ?? '').filter(Boolean).map((r) => r.replace(/^refs\/heads\//, ''));
  // WHY a name check: only `main` and well-formed backup branches are read; nothing else a repository might hold
  const wanted = [...(heads.includes('main') ? ['main'] : []), ...heads.filter(isBackupBranch).sort()];
  const trees: Tree[] = [];
  let n = 0;
  for (const branch of wanted) {
    await git(repo, ['fetch', '--no-tags', '-q', o.remoteUrl, `+refs/heads/${branch}:refs/restore/${branch}`], token);
    const has = (await git(repo, ['ls-tree', '-d', `refs/restore/${branch}`, 'Conversations'], token)).trim();
    if (!has) continue;                                                       // a branch with no chats
    const dir = path.join(o.workDir, 'trees', String(n++));
    await fsp.mkdir(dir, { recursive: true });
    await git(repo, ['--work-tree', dir, 'checkout', `refs/restore/${branch}`, '--', 'Conversations'], token, { GIT_INDEX_FILE: path.join(o.workDir, `index-${n}`) });
    trees.push({ label: branch, conversationsDir: path.join(dir, 'Conversations') });
  }
  return trees;
}

/** Everything the restore needs from a running Mesh (the same pieces the import uses). */
export type RestoreParts = Pick<ImportOptions, 'sink' | 'mineByChat' | 'onChatImported' | 'drainFeed' | 'feedView'> & { chatRoots: Array<{ runtime: MeshChatKind; dir: string }>; markerDir: string };

/** Restore into the running Mesh from the GitHub repository at `remoteUrl`. Add-only and safe to run again. */
export async function restoreFromGithub(o: { remoteUrl: string; token?: string | null; workDir: string; parts: RestoreParts }) {
  const trees = await fetchRestoreTrees({ remoteUrl: o.remoteUrl, workDir: o.workDir, token: o.token });
  try { return await runRestore({ ...o.parts, trees }); }
  finally { await fsp.rm(o.workDir, { recursive: true, force: true }).catch(() => { /* benign: a temp folder; the OS clears it */ }); }
}

type RestoreFromGithubResult =
  | { ok: true; notOnDevice: number; keptAsVersion: number; complete: boolean }
  | { ok: false; failure: { reason: 'off' | 'not-paired' | 'no-github' | 'not-available' | 'failed' } };

/** THE ENTRY POINT the app's screens call (IPC `mesh:restore-from-github`): the running Mesh and the app's GitHub connection are looked up here. A failure is logged with its real cause and answered by name, never as "nothing to restore". */
export async function restoreFromGithubNow(o: { cloudSync?: boolean } = {}): Promise<RestoreFromGithubResult> {
  // WHY first, before anything is looked up: with cloud sync off there is no GitHub to read, and the answer must not depend on whether Mesh is running
  if (!(o.cloudSync ?? cloudSyncAllowed())) return { ok: false, failure: { reason: 'not-available' } };
  const { runningMeshForImport } = await import('../boot-hook');
  const m = await runningMeshForImport();
  if (!m) return { ok: false, failure: { reason: 'off' } };
  // A device that was never paired (not one that was removed, or lost its key) can restore too: it gets its set of one, once GitHub has answered.
  const never = !m.svc.inSet() && m.svc.status().rosterCount === 0 && !(await import('../active')).needsRepairNow();
  if (!m.svc.inSet() && !never) return { ok: false, failure: { reason: 'not-paired' } };
  try {
    const { getGithubClient } = await import('../../github-client');
    const client = getGithubClient();
    if (!client) return { ok: false, failure: { reason: 'no-github' } };
    const user = await client.api('GET', '/user');
    const login = user.status === 200 && typeof user.json?.login === 'string' ? user.json.login : null;
    if (!login) return { ok: false, failure: { reason: 'no-github' } };
    const { repoNameForSpace } = await import('../../sync-spaces/space-manager');
    const remoteUrl = `https://github.com/${login}/${repoNameForSpace({ id: 'personal', kind: 'personal', root: '' })}.git`;
    if (never) await m.svc.createSet();
    const pcs = m.svc.switchoverPieces();
    const os = await import('node:os');
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'youcoded-restore-'));
    const r = await restoreFromGithub({
      remoteUrl, token: (await client.getToken())?.token ?? null, workDir,
      parts: { sink: pcs.sink, mineByChat: pcs.mineByChat, feedView: pcs.feedView, onChatImported: pcs.onChatImported, drainFeed: () => m.svc.chatFeedPoke(), chatRoots: m.chatRoots, markerDir: path.join(workDir, 'marker') }   /* WHY inside the temp folder: the progress note is never the truth (the store is) and the restore is safe to run again */,
    });
    return { ok: true, notOnDevice: r.notOnDevice, keptAsVersion: r.keptAsVersion.length, complete: r.complete };
  } catch (cause) {
    (await import('../../report-failure')).reportFailure({ what: 'restore chats from GitHub', cause, where: 'mesh.restore-github' });
    return { ok: false, failure: { reason: 'failed' } };
  }
}
