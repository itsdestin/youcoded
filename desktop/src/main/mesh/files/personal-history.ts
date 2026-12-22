// Where the Mesh history of the person's own Personal files starts, on a device that kept Personal in step through GitHub.
//
// WHY a rewritten copy of the older history and not an empty start: the devices must compare against what they last shared, or a file deleted since
// comes back and a changed one is kept twice. WHY rewritten: the older history also holds the app's own folders (personal-folders.ts), which must never be
// in this one. Each older commit is rebuilt with those left out, by a rule that depends only on the commit and its parents, so two devices get the SAME
// commit for every version they both had and the merge finds it. The older history is only read.
import fs from 'fs';
import path from 'path';
import { isAppPersonalPath } from '../../sync-spaces/personal-folders';
import { CarrierGit } from './git-run';
import type { OlderHistory } from './github-history';

// a fixed identity, and each commit keeps the older one's date: the new id is then a pure function of the older history
const AUTHOR = { GIT_AUTHOR_NAME: 'YouCoded Mesh', GIT_AUTHOR_EMAIL: 'mesh@youcoded.invalid', GIT_COMMITTER_NAME: 'YouCoded Mesh', GIT_COMMITTER_EMAIL: 'mesh@youcoded.invalid' };

/** The entries of one raw tree object that are the person's: `<mode> <name>\0<20 bytes of id>` repeated. */
function ownEntries(tree: Buffer): string {
  const lines: string[] = [];
  for (let i = 0; i < tree.length;) {
    const space = tree.indexOf(0x20, i); const nul = tree.indexOf(0, space);
    const mode = tree.toString('latin1', i, space).padStart(6, '0'); const name = tree.toString('utf8', space + 1, nul);
    const oid = tree.toString('hex', nul + 1, nul + 21); i = nul + 21;
    if (isAppPersonalPath(name) || (mode !== '040000' && !mode.startsWith('100'))) continue;
    lines.push(`${mode} ${mode === '040000' ? 'tree' : 'blob'} ${oid}\t${name}\0`);
  }
  return lines.join('');
}

/** `cat-file --batch` output -> object bodies in the order asked. */
function bodies(out: Buffer): Buffer[] {
  const found: Buffer[] = [];
  for (let i = 0; i < out.length;) {
    const eol = out.indexOf(0x0a, i); const size = Number(out.toString('latin1', i, eol).split(' ')[2]);
    if (!Number.isFinite(size)) throw new Error('the older history is missing an object');
    found.push(out.subarray(eol + 1, eol + 1 + size)); i = eol + 2 + size;
  }
  return found;
}

/**
 * Bring the rewritten older history into `into`, on top of `base` (the empty commit every device has). Returns the rewritten tip and the rewritten
 * last-known-GitHub version. `scratch` is a folder this may create and remove: the rewrite happens there, borrowing the older history's objects, so
 * only the person's own files are copied into `into`.
 */
export async function rewriteOlderPersonalHistory(old: OlderHistory, into: CarrierGit, base: string, scratch: string): Promise<{ head: string; fromGitHub: string }> {
  await fs.promises.rm(scratch, { recursive: true, force: true });
  await fs.promises.mkdir(scratch, { recursive: true });
  try {
    const gitDir = path.join(scratch, 'rewrite.git');
    const tmp = new CarrierGit({ gitDir, cwd: scratch });
    await tmp.run(['init', '--quiet', '--bare', '--initial-branch=main', gitDir]);
    await fs.promises.mkdir(path.join(gitDir, 'objects', 'info'), { recursive: true });
    await fs.promises.writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), `${path.resolve(old.gitDir, 'objects')}\n${path.resolve(into.gitDir, 'objects')}\n`);
    // parents before children
    const rows = (await tmp.run(['log', '--topo-order', '--reverse', '--format=%H %T %ct %P', old.head, old.fromGitHub, '--'])).out
      .split('\n').filter(Boolean).map((l) => { const [commit, tree, at, ...parents] = l.trim().split(' '); return { commit, tree, at, parents }; });
    const trees = [...new Set(rows.map((r) => r.tree))];
    const listings = bodies((await tmp.bytes(['cat-file', '--batch'], { input: trees.join('\n') + '\n' })).out).map(ownEntries);
    // one call writes every distinct filtered tree (a NUL after each entry, an empty entry between trees)
    const distinct = [...new Set(listings)];
    const made = (await tmp.run(['mktree', '-z', '--batch'], { input: distinct.map((l) => `${l}\0`).join('') })).out.split('\n').filter(Boolean);
    const oidOf = new Map(distinct.map((l, i) => [l, made[i]] as const));
    const treeOf = new Map(trees.map((t, i) => [t, oidOf.get(listings[i])!] as const));
    const emptyTree = (await tmp.run(['rev-parse', `${base}^{tree}`])).out.trim();
    const mapped = new Map<string, string>(); const treeAt = new Map<string, string>([[base, emptyTree]]);
    for (const r of rows) {
      const tree = treeOf.get(r.tree)!;
      const parents = [...new Set(r.parents.map((p) => mapped.get(p) ?? base))];
      if (parents.length === 0) parents.push(base);
      // a commit that changed only the app's folders is no commit here
      if (parents.length === 1 && treeAt.get(parents[0]) === tree) { mapped.set(r.commit, parents[0]); continue; }
      const env = { ...AUTHOR, GIT_AUTHOR_DATE: `${r.at} +0000`, GIT_COMMITTER_DATE: `${r.at} +0000` };
      const id = (await tmp.run(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'older history'], { env })).out.trim();
      mapped.set(r.commit, id); treeAt.set(id, tree);
    }
    const head = mapped.get(old.head)!; const fromGitHub = mapped.get(old.fromGitHub)!;
    await tmp.run(['update-ref', 'refs/heads/main', head]); await tmp.run(['update-ref', 'refs/heads/from-github', fromGitHub]);
    await into.run(['fetch', '--quiet', '--no-tags', gitDir, '+refs/heads/main:refs/remotes/mesh/older', '+refs/heads/from-github:refs/remotes/mesh/older-github']);
    return { head, fromGitHub };
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}
