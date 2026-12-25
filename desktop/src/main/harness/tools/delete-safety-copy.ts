// The safety copy taken before a Bash command that names the files it deletes. It only reads the command:
// what it cannot follow (variables, command output, scripts) is not copied, and nothing is claimed for it.
// The command is never changed, and the copying is capped so it cannot hold the command up for long.
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import {
  tokenize, splitHeredocs, commandIndex, inlineShellScript, expandHome, homeVariable, baseName, readingsOf,
  type Op, type Word,
} from '../../../shared/shell-words';
import { log } from '../../logger';

const REMOVERS = new Set(['rm', 'unlink']);
const WINDOWS_REMOVERS = new Set([...REMOVERS, 'del', 'erase', 'remove-item', 'ri', 'rd', 'rmdir']);
const CHANGE_DIR = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);

export interface SafetyCopyLimits { maxFiles: number; maxBytes: number; maxMs: number }
const LIMITS: SafetyCopyLimits = { maxFiles: 200, maxBytes: 100 * 1024 * 1024, maxMs: 3000 };

export interface NamedTarget { path: string; recursive: boolean }

/** The files and folders the command names for deletion, as absolute paths (wildcards still in them). */
export function namedDeleteTargets(
  command: string, ctx: { cwd: string; home: string; platform?: NodeJS.Platform },
): NamedTarget[] {
  const win = (ctx.platform ?? process.platform) === 'win32';
  const P = win ? path.win32 : path.posix;
  const removers = win ? WINDOWS_REMOVERS : REMOVERS;
  const out: NamedTarget[] = [];

  /** The word as a path, or null when the text does not say what it is. */
  const literal = (word: Word): string | null => {
    if (word.subs.length > 0) return null;
    const hv = homeVariable(word.value);
    if (word.vars.some((v) => !(hv && v.start === 0))) return null;
    const value = expandHome(word.value, word.tilde, ctx.home);
    return win ? value.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : value;
  };

  const analyse = (source: string, start: string | null, depth: number): void => {
    const { text } = splitHeredocs(source);
    const { tokens } = tokenize(text, !win, readingsOf(command, !win)[0]);
    let base = start;
    const stack: Array<string | null> = [];
    let words: Word[] = [];
    const run = () => {
      const cmd = words;
      words = [];
      const w = commandIndex(cmd);
      if (w >= cmd.length) return;
      const name = baseName(cmd[w].value);
      const args = cmd.slice(w + 1);
      const script = inlineShellScript(name, args);
      if (script !== null) { if (depth < 3) analyse(script, base, depth + 1); return; }
      if (CHANGE_DIR.has(name)) {
        const dest = args.find((a) => !a.value.startsWith('-'));
        const to = dest ? literal(dest) : ctx.home;
        base = to === null || dest?.glob.includes(true) ? null : P.isAbsolute(to) ? to : base && P.resolve(base, to);
        return;
      }
      if (!removers.has(name)) return;
      let recursive = false;
      let endOfFlags = false;
      const targets: Word[] = [];
      for (const a of args) {
        if (!endOfFlags && a.value === '--') { endOfFlags = true; continue; }
        if (!endOfFlags && (a.value.startsWith('-') || (win && /^(\/[a-z])+$/i.test(a.value)))) {
          if (/^-[a-zA-Z]*[rR]/.test(a.value) || /^--rec/.test(a.value) || /^-rec/i.test(a.value) || (win && /\/s/i.test(a.value))) recursive = true;
          continue;
        }
        targets.push(a);
      }
      for (const t of targets) {
        const value = literal(t);
        if (!value || (!P.isAbsolute(value) && base === null)) continue;
        const abs = P.resolve(base ?? ctx.cwd, value);
        // A quoted `*` is a real name: only unquoted ones stay wildcards.
        out.push({ path: t.glob.includes(true) ? abs : abs.replace(/[*?[]/g, '[$&]'), recursive });
      }
    };
    for (const tok of tokens) {
      const op = (tok as Op).op;
      if (!op) { words.push(tok as Word); continue; }
      run();
      if (op === '(') stack.push(base);
      else if (op === ')' && stack.length) base = stack.pop()!;
    }
    run();
  };

  try {
    analyse(command, ctx.cwd, 0);
  } catch (e) {
    log('WARN', 'FileVersions', 'a delete command could not be read for its safety copy', { error: String((e as Error).message) });
  }
  return out;
}

const WILD = /[*?[]/;
function segmentPattern(segment: string): RegExp {
  let source = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    const end = c === '[' ? segment.indexOf(']', i + 2) : -1;
    if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else if (end !== -1) { source += `[${segment.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = end; }
    else source += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 's');
}

/** The existing paths a wildcard target stands for. */
async function expand(target: string, limit: number, deadline: number): Promise<string[]> {
  if (!WILD.test(target)) return [target];
  const root = path.parse(target).root;
  let found = [root];
  for (const segment of target.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    if (!WILD.test(segment)) { found = found.map((f) => path.join(f, segment)); continue; }
    const pattern = segmentPattern(segment);
    const next: string[] = [];
    for (const dir of found) {
      if (next.length > limit || Date.now() > deadline) break;
      // benign: a folder that cannot be listed matches nothing, so nothing is claimed for it.
      for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
        if ((name.startsWith('.') && !segment.startsWith('.')) || !pattern.test(name)) continue;
        next.push(path.join(dir, name));
        if (next.length > limit) break;
      }
    }
    found = next;
  }
  return found;
}

export interface SafetyCopyResult {
  /** Files that have a kept copy and are gone now. */
  deleted: string[];
  /** Files that are gone now and have no copy. */
  uncopied: number;
  /** Something in a node_modules or .git folder was deleted and, on purpose, not copied. */
  skippedInternal: boolean;
}

/**
 * Keeps a copy of every file the command names for deletion. `keep` answers whether a copy that can be
 * put back was written. Call `settle` after the command to learn what is really gone.
 */
export async function copyBeforeDelete(
  targets: NamedTarget[], keep: (file: string, bytes: Buffer) => Promise<boolean>, limits: Partial<SafetyCopyLimits> = {},
): Promise<{ settle(): Promise<SafetyCopyResult> }> {
  const max = { ...LIMITS, ...limits };
  const deadline = Date.now() + max.maxMs;
  const kept: string[] = [];
  const missed: string[] = [];
  const internal: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  const full = () => seen.size >= max.maxFiles || bytes >= max.maxBytes || Date.now() > deadline;

  const visit = async (file: string, recursive: boolean): Promise<void> => {
    // benign: a path that is not there has nothing to copy.
    const st = await fsp.lstat(file).catch(() => null);
    // A link is removed, never what it points to.
    if (!st || st.isSymbolicLink() || seen.has(file)) return;
    // Installed packages and git's own data are never copied: not the person's files, and .git/config can hold a token.
    if (file.split(path.sep).includes('.git')) { internal.push(file); return; }
    if (st.isDirectory()) {
      if (!recursive) return;
      if (path.basename(file) === 'node_modules') { internal.push(file); return; }
      // benign: a folder that cannot be listed is one missed item, reported if it goes.
      const names = await fsp.readdir(file).catch(() => null);
      if (!names) { missed.push(file); return; }
      for (const name of names) {
        if (full()) { missed.push(file); return; }
        await visit(path.join(file, name), true);
      }
      return;
    }
    if (!st.isFile()) return;
    if (full() || bytes + st.size > max.maxBytes) { missed.push(file); return; }
    seen.add(file);
    bytes += st.size;
    try {
      (await keep(file, await fsp.readFile(file)) ? kept : missed).push(file);
    } catch (e) {
      log('WARN', 'FileVersions', 'could not copy a file before it was deleted', { code: (e as NodeJS.ErrnoException).code ?? null });
      missed.push(file);
    }
  };

  for (const t of targets) {
    // Never rejects: the command must run whatever a name does to the copying (`[z-a]` is not a pattern).
    try {
      for (const file of await expand(t.path, max.maxFiles, deadline)) await visit(file, t.recursive);
    } catch (e) {
      log('WARN', 'FileVersions', 'a delete target could not be copied', { error: String((e as Error).message) });
    }
  }

  const gone = async (file: string) => fsp.lstat(file).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
  const onlyGone = async (files: string[]) => {
    const flags = await Promise.all(files.map(gone));
    return files.filter((_, i) => flags[i]);
  };
  return {
    async settle() {
      return {
        deleted: await onlyGone(kept),
        uncopied: (await onlyGone(missed)).length,
        skippedInternal: (await onlyGone(internal)).length > 0,
      };
    },
  };
}

/** What the command's result says about the copies. Empty when nothing was deleted. */
export function safetyCopyNote(r: SafetyCopyResult, listed: boolean): string {
  const lines: string[] = [];
  const n = r.deleted.length;
  if (n && listed) lines.push(`Kept a copy of ${n} deleted file${n === 1 ? '' : 's'}: the person can put ${n === 1 ? 'it' : 'them'} back from Session files (Show deleted).`);
  if (r.skippedInternal) lines.push('node_modules and .git folders are not copied.');
  if (r.uncopied) lines.push('Some deleted files have no copy (too large, too many, unreadable, or password and key files).');
  return lines.join(' ');
}
