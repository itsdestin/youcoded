// `@other-file` lines in AGENTS.md / CLAUDE.md, read the way Claude Code reads them
// (code.claude.com/docs/en/memory → "Import additional files"): anywhere outside code, relative to the
// file that says it, `~/` for home, `\ ` for a space, four hops deep.
// The difference: Claude Code ASKS before a project's file reaches outside the working folder. There is no
// such question here yet, so that is refused and shown in the context pop-up. Your own every-project file is
// trusted, as there. Key and .env files are never read, because the text goes to the model's provider.
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPhoneDeniedPath } from '../tools/credential-paths';
import { canonicalize } from '../tools/guards';
import type { SkippedImport, SkippedImportReason } from '../../../shared/project-instruction-summary';

const MAX_HOPS = 4;
/** Far above any hand-written instructions file; larger is data someone named by mistake. */
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 40;
const MAX_TOTAL_BYTES = 1024 * 1024;

// Both strippers are single passes: a lazy regex rescans the rest of the file from every unclosed
// opener, and a 64 KB run of backticks froze the app for 19 seconds.
function stripComments(text: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = text.indexOf('<!--', at);
    const close = open < 0 ? -1 : text.indexOf('-->', open + 4);
    if (close < 0) return out + text.slice(at);
    out += `${text.slice(at, open)} `;
    at = close + 3;
  }
}

/** A code span runs from a run of backticks to the next run of the same length. */
function stripCodeSpans(block: string): string {
  const parts = block.split(/(`+)/); // runs at the odd places
  const closes = new Map<number, number>();
  const next = new Map<number, number>();
  for (let i = parts.length - 2; i > 0; i -= 2) {
    const same = next.get(parts[i].length);
    if (same !== undefined) closes.set(i, same);
    next.set(parts[i].length, i);
  }
  let out = parts[0];
  for (let i = 1; i < parts.length; i += 2) {
    const close = closes.get(i);
    if (close === undefined) out += parts[i] + parts[i + 1];
    else { out += ` ${parts[close + 1]}`; i = close; }
  }
  return out;
}

/** Every `@path` a file asks for, in order. Code and HTML comments quote; they do not ask. */
export function findImports(text: string): string[] {
  let fence: string | null = null;
  const prose: string[] = [];
  for (const line of stripComments(text).split('\n')) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
    }
    prose.push(fence === null && !marker ? line : '');
  }
  const found: string[] = [];
  // Per paragraph, so one stray backtick cannot swallow the rest of the file.
  for (const block of prose.join('\n').split(/\n[ \t\r]*\n/)) {
    const plain = stripCodeSpans(block);
    for (const match of plain.matchAll(/(?:^|\s)@((?:\\ |[^\s\\])+)/g)) {
      const raw = match[1].replace(/\\ /g, ' ').split('#')[0];
      // Claude Code's own first-character rule: a path, never a quote or another @.
      if (raw !== '/' && /^(?:[A-Za-z0-9._/]|~\/)/.test(raw) && !found.includes(raw)) found.push(raw);
    }
  }
  return found;
}

export interface ImportedFile { path: string; full: string; importedBy: string; skipped: SkippedImport[] }

export interface ImportOptions {
  /** The person's own every-project file: may reach anywhere. */
  trusted: boolean;
  /** Folders an untrusted import must resolve inside. */
  roots: readonly string[];
  /** Real paths already loaded; added to, so no file is sent twice and loops end. */
  seen: Set<string>;
}

async function realpathOr(p: string): Promise<string> {
  // benign: a path that cannot be resolved is compared as written, and the read that follows reports it
  try { return await fs.realpath(p); } catch { return p; }
}

function inside(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** The git project holding `dir`, unless that is the home folder or above it (a dotfiles repo would
 *  otherwise make everything you own part of every project under it). */
async function projectRoot(dir: string): Promise<string | null> {
  const home = await realpathOr(path.resolve(os.homedir()));
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    // Compared resolved: a home folder reached through a link must still stop the walk.
    const real = await realpathOr(at);
    if (real === home || inside(home, real)) return null;
    if (await fs.access(path.join(at, '.git')).then(() => true, () => false)) return at;
    if (path.dirname(at) === at) return null;
  }
}

/** Where a project's instructions file may import from: the chat's folder, its own, and its git project.
 *  Each as written and resolved, so a linked home folder does not read as outside. */
export async function importRoots(cwd: string, file: string): Promise<string[]> {
  const dir = path.dirname(file);
  const roots = [path.resolve(cwd), dir, await projectRoot(dir)]
    .filter((r): r is string => !!r && path.dirname(r) !== r);
  return [...new Set([...roots, ...await Promise.all(roots.map(realpathOr))])];
}

// The longer, phone's list on purpose: an import reaches the model without anyone being asked.
function isPrivate(file: string, home: string): boolean {
  return isPhoneDeniedPath(canonicalize(file, home), canonicalize(home, home))
    || /^\.env(\..*)?$|^\.envrc$/i.test(path.basename(file));
}

type Looked = { file: string; identity: string; full: string } | { file: string; reason: SkippedImportReason } | null;

/** One import: its text, why it was left out, or null when there is nothing to say (no such file). */
async function look(raw: string, from: string, opts: ImportOptions, depth: number): Promise<Looked> {
  const home = os.homedir();
  const resolve = (p: string) => (p.startsWith('~/') ? path.join(home, p.slice(2)) : path.resolve(path.dirname(from), p));
  // "See @README.md." ends a sentence, not a file name.
  let end = raw.length; // a loop for the same reason as the strippers above
  while (end > 0 && `.,;:!?)]}'"*_>`.includes(raw[end - 1])) end--;
  const trimmed = raw.slice(0, end);
  let file = resolve(raw);
  for (const candidate of raw === trimmed ? [raw] : [raw, trimmed]) {
    file = resolve(candidate);
    // Judged before the disk is touched: on Windows merely asking about \\\\server\\share signs in to it.
    if (!opts.trusted && !opts.roots.some((root) => inside(file, root))) continue;
    let identity: string;
    try { identity = await fs.realpath(file); }
    catch { continue; }
    if (!opts.trusted && !opts.roots.some((root) => inside(identity, root))) return { file, reason: 'outside' };
    const realHome = await realpathOr(home);
    if (isPrivate(file, home) || isPrivate(identity, realHome)) return { file, reason: 'private' };
    if (opts.seen.has(identity)) return null;
    try {
      const stat = await fs.stat(identity);
      // A folder ("@src") is a mention, and anything but a plain file could never finish reading.
      if (!stat.isFile()) return null;
      if (depth > MAX_HOPS) return { file, reason: 'too-deep' };
      if (stat.size > MAX_FILE_BYTES) return { file, reason: 'too-big' };
      const full = await fs.readFile(identity, 'utf8');
      if (full.includes('\0')) return { file, reason: 'not-text' };
      return { file, identity, full };
    } catch {
      return { file, reason: 'unreadable' };
    }
  }
  const shown = resolve(trimmed);
  const outside = !opts.trusted && !opts.roots.some((root) => inside(shown, root));
  // Only what was clearly meant as a file is reported: "@types/node", "@/components/Button.tsx" and "@someone" are words.
  const meant = /\.(md|mdc|markdown|txt)$/i.test(trimmed)
    || (outside && (/^(~\/|\.\.\/)/.test(trimmed) || (inside(shown, home) && path.isAbsolute(trimmed) && path.extname(trimmed) !== '')));
  return meant ? { file: shown, reason: outside ? 'outside' : 'missing' } : null;
}

/** Everything `root` imports, each file after the one that asked for it, plus what was left out
 *  (`skipped` belongs to `root`; each imported file carries its own). */
export async function expandImports(
  root: { path: string; full: string },
  opts: ImportOptions,
): Promise<{ files: ImportedFile[]; skipped: SkippedImport[] }> {
  const files: ImportedFile[] = [];
  let bytes = 0;
  const walk = async (from: string, text: string, depth: number): Promise<SkippedImport[]> => {
    const skipped: SkippedImport[] = [];
    const skip = (file: string, reason: SkippedImportReason) => {
      if (!skipped.some((s) => s.path === file)) skipped.push({ path: file, reason });
    };
    for (const raw of findImports(text)) {
      const got = await look(raw, from, opts, depth);
      if (!got) continue;
      if ('reason' in got) { skip(got.file, got.reason); continue; }
      if (files.length >= MAX_FILES || bytes + got.full.length > MAX_TOTAL_BYTES) { skip(got.file, 'limit'); continue; }
      opts.seen.add(got.identity);
      bytes += got.full.length;
      const entry: ImportedFile = { path: got.file, full: got.full, importedBy: from, skipped: [] };
      files.push(entry);
      entry.skipped = await walk(got.file, got.full, depth + 1);
    }
    return skipped;
  };
  const skipped = await walk(root.path, root.full, 1);
  return { files, skipped };
}
