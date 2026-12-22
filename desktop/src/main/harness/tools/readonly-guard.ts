// The two checks "commands that never ask" needs that a text parser cannot do
// (the text rules are in shared/safe-readonly-commands.ts).
//  1. pathsAreNotSecret: a listed command may still be POINTED at a credential,
//     directly or through a link. Every word runs through the file tools' path
//     guard; a refusal means "ask". bash-secret-paths.ts still runs afterwards.
//  2. gitSettingsRunNothing: a downloaded project's .git/config can make plain
//     read commands launch programs. If it names any, or cannot be read, git asks.
//     `git config --file … --list -z` itself runs nothing.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Allowance } from '../../../shared/work-limit';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { checkPathGuard, canonicalize, realpathNearestSync } from './guards';
import { isPhoneDeniedPath, isSearchExcludedPath } from './credential-paths';
import { readOnlyVerdict } from '../../../shared/safe-readonly-commands';
import { namePiecesMatch, type NamePiece } from '../../../shared/wildcard-match';

const execFileAsync = promisify(execFile);

/** Words checked per command line; a longer line simply asks (it is not an everyday command). */
const MAX_WORDS_CHECKED = 80;

/** A folder CONTAINING the home credential folders (home, its parents, `/`): grep -r or rg there reads them without naming one. */
function containsCredentialFolders(dirWord: string, cwd: string): boolean {
  const home = os.homedir();
  const expanded = dirWord === '~' ? home : dirWord.startsWith('~/') ? path.join(home, dirWord.slice(2)) : dirWord;
  const abs = path.resolve(cwd, expanded);
  // The guards' own link-following helper.
  const real = realpathNearestSync(abs) ?? abs;
  const homeReal = realpathNearestSync(home);
  const homes = homeReal && homeReal !== home ? [home, homeReal] : [home];
  for (const h of homes) {
    for (const sub of ['.ssh', '.aws', '.gnupg', '.claude', '.youcoded']) {
      const target = path.join(h, sub);
      for (const c of new Set([abs, real])) {
        if (target === c || target.startsWith(c.endsWith(path.sep) ? c : c + path.sep)) return true;
      }
    }
  }
  return false;
}

/** Extra places a look-only command must not read silently: the phone's deny list, the app's settings and saved
 *  approvals, and process/device files (environments hold keys; /dev streams forever). Typed AND real location. */
function isExtraDenied(word: string, cwd: string): boolean {
  const home = os.homedir();
  const expanded = word === '~' ? home : word.startsWith('~/') ? path.join(home, word.slice(2)) : word;
  const typed = canonicalize(expanded, cwd);
  const realAbs = realpathNearestSync(path.resolve(cwd, expanded));
  for (const c of new Set([typed, realAbs ? canonicalize(realAbs, cwd) : typed])) {
    const lower = c.toLowerCase();
    if (lower.startsWith('/proc/') || lower === '/proc') return true;
    if ((lower.startsWith('/dev/') || lower === '/dev') && lower !== '/dev/null') return true;
    if (/\/\.(youcoded|claude)(\/|$)/.test(lower) || /\/\.claude\.json$/.test(lower) || /\/\.config\/(youcoded|claude)(\/|$)/.test(lower)) return true;
    if (isPhoneDeniedPath(c, canonicalize(home, cwd))) return true;
  }
  return false;
}

/** Past this a recursive search just asks. */
const MAX_SEARCH_ENTRIES = 60_000;

/**
 * A recursive content search prints file contents, so it must not run quietly over a folder holding a file the Grep
 * tool refuses (credential-paths.ts' isSearchExcludedPath). Walks without following links; false ("ask") if one is
 * found, the tree is too big, or a folder is unreadable.
 */
export async function searchTreeHasNoSecrets(words: string[], cwd: string): Promise<boolean> {
  const roots: string[] = [];
  for (const w of words.slice(1)) {
    if (w.startsWith('-')) continue;
    const expanded = w === '~' ? os.homedir() : w.startsWith('~/') ? path.join(os.homedir(), w.slice(2)) : w;
    const abs = path.resolve(cwd, expanded);
    if (await fs.promises.lstat(abs).then(() => true, () => false)) roots.push(abs);
  }
  // With no real path named, the shell's folder is searched.
  if (roots.length === 0) roots.push(path.resolve(cwd));
  let seen = 0;
  // Plain ripgrep skips dot-files; -u/--hidden/--no-ignore and grep -r do not.
  const rgOnly = words[0] === 'rg' && !words.some((w) => /^(grep|egrep|fgrep)$/.test(w));
  const widened = words.some((w) => /^--(hidden|unrestricted|no-ignore.*)$/.test(w) || /^-[A-Za-z]*u[A-Za-z]*$/.test(w));
  const skipsHidden = rgOnly && !widened;
  const looksSecret = async (p: string): Promise<boolean> => {
    const norm = p.replace(/\\/g, '/');
    if (/(^|\/)\.git\/config$/.test(norm)) {
      // A repo's settings are secret only when a saved web address carries a login.
      const text = await fs.promises.readFile(p, 'utf8').catch(() => null);
      return text === null || /:\/\/[^/\s@]+@/.test(text.slice(0, 65536));
    }
    return isSearchExcludedPath(norm);
  };
  const walk = async (p: string): Promise<boolean> => {
    if (++seen > MAX_SEARCH_ENTRIES) return false;
    if (skipsHidden && path.basename(p).startsWith('.') && !roots.includes(p)) return true;
    if (await looksSecret(p)) return false;
    let st: fs.Stats;
    try { st = await fs.promises.lstat(p); } catch { return false; }
    if (!st.isDirectory()) return true;
    let names: string[];
    try { names = await fs.promises.readdir(p); } catch { return false; }
    for (const n of names) if (!(await walk(path.join(p, n)))) return false;
    return true;
  };
  for (const r of roots) if (!(await walk(r))) return false;
  return true;
}

/** Past these a wildcard just asks. */
const MAX_WILDCARD_MATCHES = 400;
/** Most folders read while expanding wildcards. */
const MAX_WILDCARD_FOLDERS = 200;

/** What the shell would turn each wildcard word into, or null meaning "ask".
 *
 *  Checked on the real folder because an expanded file NAME can be anything (`-o`, `--output=x`, `id_rsa`): every
 *  match is judged like a typed word, and one starting with `-` makes the command ask. The text rules already keep a
 *  wildcard from matching hidden names. Matches are written as the word was (`src/*.ts` → `src/a.ts`). */
export async function expandWildcards(globs: string[], here: string): Promise<string[] | null> {
  const out: string[] = [];
  let folders = 0;
  for (const word of globs) {
    const pieces = word.split('/');
    let level: Array<{ rel: string; abs: string }> = [{ rel: '', abs: here }];
    for (let k = 0; k < pieces.length; k++) {
      const piece = pieces[k];
      const last = k === pieces.length - 1;
      const next: Array<{ rel: string; abs: string }> = [];
      for (const base of level) {
        if (!/[*?]/.test(piece)) {
          const abs = path.join(base.abs, piece);
          if (await fs.promises.lstat(abs).then(() => true, () => false)) next.push({ rel: base.rel + piece, abs });
          continue;
        }
        if (++folders > MAX_WILDCARD_FOLDERS) return null;
        let names: string[];
        try { names = await fs.promises.readdir(base.abs); } catch { continue; } // not a folder / unreadable: the shell matches nothing here
        // The shell's * and ? never match a leading dot.
        // Not a regular expression: `a*a*a*a*b` can backtrack for minutes with the app waiting.
        const wanted: NamePiece[] = piece.split('').map((c) => (c === '*' ? { star: true } : c === '?' ? { any: true } : { lit: c }));
        for (const name of names) {
          if (name.startsWith('.') || !namePiecesMatch(wanted, name, true)) continue;
          next.push({ rel: base.rel + name, abs: path.join(base.abs, name) });
          if (next.length + out.length > MAX_WILDCARD_MATCHES) return null;
        }
      }
      // Folders continue with a slash.
      if (last) level = next;
      else {
        const dirs: Array<{ rel: string; abs: string }> = [];
        for (const m of next) if (await fs.promises.stat(m.abs).then((st) => st.isDirectory(), () => false)) dirs.push({ rel: m.rel + '/', abs: m.abs });
        level = dirs;
      }
    }
    for (const m of level) {
      // A match starting with `-` would be read as an option.
      if (m.rel.split('/').pop()!.startsWith('-')) return null;
      out.push(m.rel);
      if (out.length > MAX_WILDCARD_MATCHES) return null;
    }
  }
  return out;
}

/** A PATH with an empty or `.` entry would let a file in the project stand in for `ls`. */
function pathIsClean(pathVar: string | undefined = process.env.PATH): boolean {
  if (!pathVar) return false;
  return pathVar.split(path.delimiter).every((e) => e !== '' && e !== '.' && path.isAbsolute(e));
}

export function pathsAreNotSecret(words: string[], cwd: string, readsFolders = false, readsFromCwd = false, maxWords = MAX_WORDS_CHECKED): boolean {
  if (words.length > maxWords) return false;
  // `grep -r x ~` names no secret yet reads them all. Folder-reading commands only, so `ls ~` stays quiet.
  if (readsFolders) {
    for (const w of words) if (containsCredentialFolders(w, cwd)) return false;
    // With no folder named, the shell's folder is read.
    if (readsFromCwd && containsCredentialFolders('.', cwd)) return false;
  }
  for (const raw of words) {
    // `--flag=value`: judge the value too.
    const candidates = new Set<string>([raw]);
    const eq = raw.indexOf('=');
    if (eq > 0) candidates.add(raw.slice(eq + 1));
    for (const c of candidates) {
      if (c === '' || c.startsWith('-') && !c.includes('/') && !c.includes('.')) continue;
      // 'external' asks too, not just 'deny': a look-only command must not be quieter than the file tools.
      if (c === '/dev/null') continue; // reading nothing is harmless
      const home = os.homedir();
      // The path guard does not expand `~`.
      const real = c === '~' ? home : c.startsWith('~/') ? path.join(home, c.slice(2)) : c;
      if (checkPathGuard(real, cwd).kind !== 'ok') return false;
      if (isExtraDenied(c, cwd)) return false;
    }
  }
  return true;
}

// Settings that make a read-only git command launch something or reach elsewhere.
// Keys are lower-cased section.name (a subsection keeps its case).
const RUNS_PROGRAMS = [
  /^core\.(fsmonitor|pager|sshcommand|gitproxy|hookspath|askpass|alternaterefscommand|attributesfile|editor)$/,
  /^diff\.external$/,
  /^diff\..*\.(textconv|command|binary)$/,
  /^(include|includeif)\./,
  /^filter\./,
  /^merge\..*\.driver$/,
  /^gpg\./,
  /^log\.showsignature$/,
  /^credential\./,
  /^uploadpack\./,
  /^receive\./,
  /^pager\./,
  /^alias\./,
  /^extensions\./,
  // A saved log format with signature placeholders runs gpg on signed commits.
  /^pretty\./,
  /^format\.pretty$/,
  // A partial clone fetches from its remote during a read: network plus helpers.
  /^remote\..*\.(promisor|partialclonefilter|uploadpack|receivepack|vcs|proxy)$/,
  /^(protocol|http)\./,
  /^url\..*\.(insteadof|pushinsteadof)$/,
  /^submodule\..*\.(update|fetchrecurse)$/,
];
const FALSE_VALUE = /^(false|0|no|off)$/i;

/** Pure: do these config entries name anything that runs a program? */
export function configRunsPrograms(entries: Array<[string, string]>): boolean {
  for (const [rawKey, value] of entries) {
    const first = rawKey.indexOf('.');
    const last = rawKey.lastIndexOf('.');
    const key = first === last ? rawKey.toLowerCase()
      : `${rawKey.slice(0, first).toLowerCase()}.${rawKey.slice(first + 1, last)}.${rawKey.slice(last + 1).toLowerCase()}`;
    // A setting turned OFF runs nothing.
    if (/^core\.fsmonitor$/.test(key) && FALSE_VALUE.test(value.trim())) continue;
    if (RUNS_PROGRAMS.some((rx) => rx.test(key))) return true;
  }
  return false;
}

/** The git folder(s) a command run in `startDir` would read settings from, or null if none is found. */
async function findGitDirs(startDir: string, rootOut?: { root?: string }): Promise<string[] | null> {
  const exists = (p: string) => fs.promises.lstat(p).then((s) => s, () => null);
  let dir = path.resolve(startDir);
  for (let hops = 0; hops < 64; hops++) {
    const dotGit = path.join(dir, '.git');
    const st = await exists(dotGit);
    if (st) {
      if (rootOut) rootOut.root = dir;
      if (st.isDirectory()) return [dotGit];
      // A `.git` FILE points at the real folder (worktrees, submodules).
      let text: string;
      try { text = await fs.promises.readFile(dotGit, 'utf8'); } catch { return []; }
      const m = /^gitdir:\s*(.+)\s*$/m.exec(text.slice(0, 4096));
      if (!m) return [];
      const gd = path.resolve(dir, m[1].trim());
      const dirs = [gd];
      try {
        const common = (await fs.promises.readFile(path.join(gd, 'commondir'), 'utf8')).trim();
        if (common) dirs.push(path.resolve(gd, common));
      } catch { /* no commondir: a plain gitdir */ }
      return dirs;
    }
    // A bare repository is also found by git.
    if ((await exists(path.join(dir, 'HEAD'))) && (await exists(path.join(dir, 'objects'))) && (await exists(path.join(dir, 'refs')))) return [dir];
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return [];
}

/** Hooks git runs from plain read commands (`git status`, `git diff` rewrite the index). A repo shipping one asks. */
const READ_TRIGGERED_HOOKS = ['post-index-change', 'reference-transaction', 'fsmonitor-watchman', 'pre-auto-gc', 'post-rewrite'];

/** True only when the repo's settings run nothing. No repo → true; anything unreadable → false. */
export async function gitSettingsRunNothing(startDir: string): Promise<boolean> {
  const rootOut: { root?: string } = {};
  const dirs = await findGitDirs(startDir, rootOut);
  if (dirs === null) return true;
  if (dirs.length === 0) return false;
  if (!(await gitDirsRunNothing(dirs))) return false;
  // Submodules have their OWN settings and `git status` runs inside them (a downloaded archive can carry one).
  if (rootOut.root) {
    let out: string;
    try {
      // The overrides stop git running anything while listing files.
      const r = await execFileAsync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/nonexistent', '--no-optional-locks', 'ls-files', '-s', '-z'],
        { cwd: rootOut.root, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
      out = r.stdout;
    } catch { return false; }
    const links = out.split('\0').filter((r) => r.startsWith('160000 ')).map((r) => r.slice(r.indexOf('\t') + 1));
    if (links.length > 50) return false;
    for (const rel of links) {
      const nested = await findGitDirs(path.join(rootOut.root, rel));
      if (nested === null) continue; // not checked out: nothing to run
      if (nested.length === 0 || !(await gitDirsRunNothing(nested))) return false;
    }
  }
  return true;
}

async function gitDirsRunNothing(dirs: string[]): Promise<boolean> {
  for (const gd of dirs) {
    for (const hook of READ_TRIGGERED_HOOKS) {
      if (await fs.promises.lstat(path.join(gd, 'hooks', hook)).then(() => true, () => false)) return false;
    }
    for (const name of ['config', 'config.worktree']) {
      const file = path.join(gd, name);
      if (!(await fs.promises.lstat(file).then(() => true, () => false))) continue;
      let out: string;
      try {
        // `--file` reads only this file and runs nothing.
        const r = await execFileAsync('git', ['config', '--file', file, '--list', '-z'], { timeout: 10_000, maxBuffer: 1024 * 1024 });
        out = r.stdout;
      } catch { return false; }
      const entries: Array<[string, string]> = out.split('\0').filter(Boolean).map((rec) => {
        const i = rec.indexOf('\n');
        return i < 0 ? [rec, ''] : [rec.slice(0, i), rec.slice(i + 1)];
      });
      if (configRunsPrograms(entries)) return false;
    }
  }
  return true;
}

/** The checks the built-in read-only rule needs for one command; undefined when it is not on the list. */
export async function readOnlyChecksFor(subject: string, here: string, powershell: boolean, envChanged = false, work?: Allowance): Promise<{ pathsOk: boolean; gitOk: boolean } | undefined> {
  const v = readOnlyVerdict(subject, { powershell }, work);
  if (!v.safe) return undefined;
  // An earlier approved command may have changed the shell's saved variables (PATH, git helpers), so what `ls` runs
  // is unknown: nothing is quiet once the chat has changed any.
  if (envChanged) return { pathsOk: false, gitOk: false };
  // Wildcards are expanded on the real folder and each match judged like a typed word.
  const matches = v.globs.length > 0 ? await expandWildcards(v.globs, here) : [];
  return {
    pathsOk: matches !== null && pathIsClean() && pathsAreNotSecret(v.words, here, v.readsFolders, v.readsFromCwd)
      && (matches.length === 0 || pathsAreNotSecret(matches, here, false, false, MAX_WILDCARD_MATCHES))
      && (!v.readsFromCwd || await searchTreeHasNoSecrets([...v.words, ...(matches ?? [])], here)),
    gitOk: v.usesGit ? await gitSettingsRunNothing(here) : true,
  };
}
