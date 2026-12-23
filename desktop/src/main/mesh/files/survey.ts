// A look at a folder that is NOT shared yet: what a first snapshot of it would contain, by the very rules the snapshot uses. Nothing is written into the folder and nothing is registered.
//
// WHY git itself answers "what would travel": the snapshot is `git add -A` over the folder with this app's own ignore list plus the project's own `.gitignore` files, so asking git
// (`ls-files --others --exclude-standard`) with the same ignore list is exact where a hand-written walk would only be close. The list then goes through the SAME strict check every copy goes through
// (scanTree: links, odd names, depth, count, name clashes on case-folding disks), so a project that cannot be copied is known BEFORE anything is shared, and the confirmation never says "fine" for it.
// The git directory used is a throw-away one in the mesh's own state folder, never inside the person's project.
import fs from 'fs';
import path from 'path';
import { DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES } from '../../sync-spaces/guards';
import { CarrierGit } from './git-run';
import { LOOK_MAX_ENTRIES, LOOK_MAX_MS } from './fetch-place';
import { keynotesOnDisk } from './keynote';
import { MAYBE_GENERATED, generatedAmong } from './generated';
import { cannotTravel, neverSyncRule, scanTree, type Issue, type TreeEntry } from './inbound';
import type { Stay } from './fetch-wire';

export interface Survey {
  /** Files that would travel, and their bytes. */
  files: number; bytes: number; /** large files' own size */ largeBytes?: number;
  /** Secrets and over-size files (a short list) and how many in all; generated folders are added by the caller's walk. */
  stays: Stay[]; staysTotal: number;
  /** The look was stopped early (too many entries or too long): the project is too large to copy. */
  cut: boolean;
  /** Why the snapshot would be refused (empty: fine). */
  issues: Issue[];
}

export async function surveyFolder(root: string, o: { workDir: string; signal?: AbortSignal; maxVisited?: number; budgetMs?: number; keep?: number; now?: () => number; /** files over this travel on their own (files/large.ts) */ largeBytes?: number }): Promise<Survey> {
  const now = o.now ?? Date.now; const start = now();
  const maxVisited = o.maxVisited ?? LOOK_MAX_ENTRIES; const budget = o.budgetMs ?? LOOK_MAX_MS; const keep = o.keep ?? 100;
  await fs.promises.mkdir(o.workDir, { recursive: true, mode: 0o700 });
  const gd = await fs.promises.mkdtemp(path.join(o.workDir, 'survey-'));
  try {
    const git = new CarrierGit({ gitDir: gd, cwd: o.workDir, timeoutMs: budget });
    await git.run(['init', '--bare', '-q']);
    await fs.promises.mkdir(path.join(gd, 'info'), { recursive: true });
    await fs.promises.writeFile(path.join(gd, 'info', 'exclude'), [...DEFAULT_IGNORES, '!*.key', ...MAYBE_GENERATED.map((d) => `!${d}/`)].join('\n') + '\n');   // (which "*.key" is a secret is decided below, keynote.ts)
    const listed = await git.bytes(['ls-files', '--others', '--exclude-standard', '-z'], { workTree: root, signal: o.signal, ok: true, timeoutMs: budget });
    if (o.signal?.aborted) throw new Error('stopped');
    // a failed or cut-short listing is "too large to look at", never "nothing there"
    if (listed.code !== 0) return { files: 0, bytes: 0, stays: [], staysTotal: 0, cut: true, issues: [] };
    const names = listed.out.toString('utf8').split('\0').filter(Boolean);
    const generated = await generatedAmong(root, names, async () => false);
    if (names.length > maxVisited) return { files: 0, bytes: 0, stays: [], staysTotal: 0, cut: true, issues: [] };
    const entries: TreeEntry[] = []; const stays: Stay[] = []; let staysTotal = 0; let files = 0; let bytes = 0; let largeBytes = 0;
    for (const rel of names) {
      if (o.signal?.aborted) throw new Error('stopped');
      if (now() - start > budget) return { files, bytes, stays, staysTotal, cut: true, issues: [] };
      const st = await fs.promises.lstat(path.join(root, rel)).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
      if (!st) continue;   // it vanished while looking
      // a link, or a folder that is a repository of its own, is left out of what travels (the snapshot's rule): neither counts nor stops the copy
      if (!st.isFile() || cannotTravel(rel) || generated.some((d) => rel.startsWith(`${d}/`))) continue;   // the snapshot leaves these out too
      // secrets never leave the folder; files over the cap stay behind too (staging unstages them): neither is part of the tree that is checked
      if (neverSyncRule(rel, await keynotesOnDisk(root, [rel]))) { staysTotal++; if (stays.length < keep) stays.push({ path: rel, why: 'never-sync' }); continue; }
      const large = o.largeBytes !== undefined && st.size > o.largeBytes;
      if (!large && st.size > MAX_SYNC_FILE_BYTES) { staysTotal++; if (stays.length < keep) stays.push({ path: rel, why: 'over-cap' }); continue; }
      entries.push({ mode: (st.mode & 0o111) !== 0 ? '100755' : '100644', type: 'blob', oid: '', size: large ? 100 : st.size, path: rel });
      files++; if (large) largeBytes += st.size; else bytes += st.size;
    }
    return { files, bytes, ...(largeBytes ? { largeBytes } : {}), stays, staysTotal, cut: false, issues: scanTree(entries).issues };
  } finally { await fs.promises.rm(gd, { recursive: true, force: true }); }
}
