// The Git Branch label for native sessions, which have no Claude Code status line. Same shape as
// hook-scripts/statusline.sh writes: "<repo>/<branch>", "HEAD" when detached. Plain file reads, no
// git subprocess: it runs on every status push.
import fs from 'fs';
import path from 'path';

export async function gitBranchLabel(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  try {
    if (!(await fs.promises.stat(cwd)).isDirectory()) return null;
  } catch {
    return null;
  }
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    const st = await fs.promises.stat(dotGit).catch(() => null);
    if (st) {
      let gitDir = dotGit;
      if (st.isFile()) {
        // A worktree (or submodule): `.git` is a file naming the real git dir.
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.promises.readFile(dotGit, 'utf8').catch(() => ''));
        if (!m) return null;
        gitDir = path.resolve(dir, m[1]);
      }
      const head = await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => null);
      if (head === null) return null;
      const ref = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(head);
      return `${await repoName(gitDir, dir)}/${ref ? ref[1] : 'HEAD'}`;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The repository's name, not the folder's (a worktree's folder says nothing about its repo):
 *  from the origin address, else the main checkout's folder, reached through `commondir`. */
async function repoName(gitDir: string, worktreeDir: string): Promise<string> {
  const common = await fs.promises.readFile(path.join(gitDir, 'commondir'), 'utf8')
    .then(t => path.resolve(gitDir, t.trim())).catch(() => gitDir);
  const config = await fs.promises.readFile(path.join(common, 'config'), 'utf8').catch(() => '');
  const origin = /\[remote "origin"\][^[]*?^\s*url\s*=\s*(\S+)/m.exec(config);
  if (origin) return path.basename(origin[1].replace(/\/+$/, '')).replace(/\.git$/, '');
  return path.basename(common) === '.git' ? path.basename(path.dirname(common)) : path.basename(worktreeDir);
}
