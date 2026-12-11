// Keep this app's hidden `.youcoded/` folder out of the person's OWN git history.
//
// WHY: sharing a project puts a hidden `.youcoded/` folder inside it. If the project is also a git repository of its own, `git status` would show that folder as new and an `add .` would commit it.
// The person's tracked `.gitignore` is theirs and is never touched; git's per-clone private ignore file (`.git/info/exclude`) is the place for a tool's own folder. Only when `.git` is an ordinary
// folder (a linked work tree or a submodule keeps its info elsewhere and is left alone), and only when nothing already ignores the folder. A failure to write is logged and never stops anything.
import fs from 'fs';
import path from 'path';

const LINE = '.youcoded/';
const IGNORES = new Set(['.youcoded', '.youcoded/', '/.youcoded', '/.youcoded/', '.youcoded/*', '/.youcoded/*']);
const ignoresIt = (text: string): boolean => text.split(/\r?\n/).some((l) => IGNORES.has(l.trim()));

export async function ensureYoucodedExcluded(root: string, log?: (note: string) => void): Promise<void> {
  try {
    const dotGit = path.join(root, '.git');
    const st = await fs.promises.lstat(dotGit).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (!st || !st.isDirectory()) return;   // no repository of its own (or a link/file form we do not touch)
    const info = path.join(dotGit, 'info'); const exclude = path.join(info, 'exclude');
    // WHY links are left alone: a link in either place could make the append write somewhere else (a file outside the project)
    for (const p of [info, exclude]) { const l = await fs.promises.lstat(p).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }); if (l?.isSymbolicLink()) { log?.('the project\'s own git has a link where its private ignore list belongs; it was left alone'); return; } }
    const read = async (p: string): Promise<string> => fs.promises.readFile(p, 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return ''; throw e; });
    // already ignored by the private file or by the person's own ignore file: nothing to add
    if (ignoresIt(await read(exclude)) || ignoresIt(await read(path.join(root, '.gitignore')))) return;
    await fs.promises.mkdir(info, { recursive: true });
    const cur = await read(exclude);
    await fs.promises.appendFile(exclude, `${cur === '' || cur.endsWith('\n') ? '' : '\n'}${LINE}\n`);
  } catch (e) {
    log?.(`could not hide the sync folder from the project's own git: ${String((e as Error).message).slice(0, 80)}`);
  }
}
