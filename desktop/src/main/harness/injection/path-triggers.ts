// Path-triggered content, shown once work touches a matching path: nested
// AGENTS.md/CLAUDE.md below cwd, and .claude/rules/*.md with `paths:`. The ROOT
// instruction file is excluded (already in the system prompt). Rules are read once
// per session, nested files as paths are touched; all reads are async.
import * as fs from 'fs';
import * as path from 'path';
import { log } from '../../logger';
import { expandImports, importRoots } from './instruction-imports';

export interface PathTrigger {
  /** Stable identity, so a trigger is injected at most once per session. */
  id: string;
  /** Human-readable origin, shown to the model. */
  source: string;
  body: string;
}

export interface TriggerIndex {
  /** Triggers the path activates, LEAST specific first, so the most specific is read last. */
  match(touchedPath: string): PathTrigger[];
  /** Looks for nested instruction files on the way to these paths. `match` knows only what this has found. */
  prepare?(touchedPaths: readonly string[]): Promise<void>;
  /** The `.claude/rules` files this chat can actually load, for the context pop-up. */
  rules?: ReadonlyArray<{ path: string; globs: string[] }>;
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'];
// Not this project's instructions (a dependency's CLAUDE.md must not be injected).
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'target', 'vendor', 'coverage']);

/** existsSync's async twin: true for anything at `p` (file or directory). */
async function exists(p: string): Promise<boolean> {
  try { await fs.promises.access(p); return true; } catch { return false; }
}

/** The folder's instruction file. AGENTS.md wins over CLAUDE.md, as in prompt-assembly. */
async function instructionFileIn(dir: string): Promise<string | undefined> {
  const paths = INSTRUCTION_FILES.map((name) => path.join(dir, name));
  const there = await Promise.all(paths.map(exists));
  return paths.find((_, i) => there[i]);
}

async function isRealFolder(dir: string): Promise<boolean> {
  // benign: a folder that cannot be looked at has no instructions to give
  try { return (await fs.promises.lstat(dir)).isDirectory(); } catch { return false; }
}

/** Nested instruction files, looked for only on the way to a path the work touches. Never search the tree
 *  up front: a chat's folder can be the whole home folder, with internet drives inside it. */
class NestedInstructions {
  private readonly found = new Map<string, PathTrigger>();
  private readonly looking = new Map<string, Promise<boolean>>();
  constructor(private readonly root: string) {}

  /** Folders from just below the root down to `abs`, broad to narrow. The root's own file is in the system prompt. */
  private foldersTo(abs: string): string[] {
    const rel = path.relative(this.root, abs);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return [];
    const folders: string[] = [];
    let dir = this.root;
    for (const name of rel.split(path.sep)) {
      if (SKIP_DIRS.has(name) || name.startsWith('.')) break;
      folders.push(dir = path.join(dir, name));
    }
    return folders;
  }

  async lookAlong(abs: string): Promise<void> {
    for (const dir of this.foldersTo(abs)) {
      if (!await this.lookIn(dir)) return;
    }
  }

  /** Only a hit is remembered, so a file added during the chat is picked up. A look still waiting is
   *  shared: a drive that has stopped answering must not take another file worker on every touch. */
  private lookIn(dir: string): Promise<boolean> {
    if (this.found.has(dir)) return Promise.resolve(true);
    let look = this.looking.get(dir);
    if (!look) {
      look = this.readIn(dir).finally(() => this.looking.delete(dir));
      this.looking.set(dir, look);
    }
    return look;
  }

  /** False when there is nothing to look in below. A linked folder is not followed: it can lead outside
   *  the project. */
  private async readIn(dir: string): Promise<boolean> {
    if (!await isRealFolder(dir)) return false;
    try {
      const file = await instructionFileIn(dir);
      const hit = file && await readTrigger(this.root, file, 'instructions');
      if (!hit) return true;
      // Mac and Windows accept a path typed in any letter case; the id must be the same for all of them.
      const id = `instructions:${path.join(await fs.promises.realpath(dir), path.basename(file))}`;
      this.found.set(dir, { ...hit, id });
    } catch (err) {
      log('WARN', 'PathTriggers', 'could not read nested instructions', { dir, error: String(err) });
    }
    return true;
  }

  along(abs: string): PathTrigger[] {
    return this.foldersTo(abs).flatMap((dir) => this.found.get(dir) ?? []);
  }
}

async function readTrigger(cwd: string, file: string, kind: string): Promise<PathTrigger | null> {
  let body: string;
  try { body = (await fs.promises.readFile(file, 'utf8')).trim(); } catch { return null; }
  // An empty file is not a trigger.
  if (!body) return null;
  // A nested instructions file brings what it `@`-imports, under the same limits as the root one. Rules do not.
  if (kind === 'instructions') {
    const seen = new Set([await fs.promises.realpath(file).catch(() => file)]);
    const { files } = await expandImports({ path: file, full: body }, { trusted: false, roots: await importRoots(cwd, file), seen });
    body = [body, ...files.map((f) => `<imported source="${path.relative(cwd, f.path)}">\n${f.full.trim()}\n</imported>`)].join('\n\n');
  }
  return { id: `${kind}:${file}`, source: path.relative(cwd, file), body };
}

/** Expand `{a,b}` (nested allowed) into plain globs, as rule authors expect from
*  Claude Code. Capped against pathological patterns. */
const MAX_BRACE_EXPANSIONS = 64;
function expandBraces(glob: string): string[] {
  let depth = 0, open = -1;
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '{') { if (depth++ === 0) open = i; }
    else if (glob[i] === '}' && depth > 0 && --depth === 0) {
      const alts: string[] = [];
      let d = 0, start = open + 1;
      for (let k = open + 1; k < i; k++) {
        if (glob[k] === '{') d++;
        else if (glob[k] === '}') d--;
        else if (glob[k] === ',' && d === 0) { alts.push(glob.slice(start, k)); start = k + 1; }
      }
      alts.push(glob.slice(start, i));
      // A lone `{x}` is not an alternative list; keep it literal like bash does.
      if (alts.length < 2) return [glob];
      const out: string[] = [];
      for (const alt of alts) {
        for (const rest of expandBraces(glob.slice(0, open) + alt + glob.slice(i + 1))) {
          out.push(rest);
          if (out.length >= MAX_BRACE_EXPANSIONS) return out;
        }
      }
      return out;
    }
  }
  return [glob];
}

/** The characters a `[…]` body allows, or null for a range that runs backwards (`[z-a]`). */
function setOf(body: string): ((c: string) => boolean) | null {
  const not = body[0] === '!' || body[0] === '^';
  const ranges: Array<[string, string]> = [];
  for (let i = not ? 1 : 0; i < body.length; i++) {
    const high = body[i + 1] === '-' && i + 2 < body.length ? body[i + 2] : body[i];
    if (high < body[i]) return null;
    ranges.push([body[i], high]);
    if (body[i + 1] === '-' && i + 2 < body.length) i += 2;
  }
  return (c) => ranges.some(([low, high]) => c >= low && c <= high) !== not;
}

/** One segment's glob as a test: `*`/`?` stay in the segment, `[..]` are sets, the
*  rest (including unclosed or backwards sets) is literal. Not a RegExp: several
*  `*` in one name could hang the app. */
function segmentMatcher(seg: string): (name: string) => boolean {
  const pieces: Array<'*' | ((c: string) => boolean)> = [];
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    const close = c === '[' ? seg.indexOf(']', i + 2) : -1;
    const set = close === -1 ? null : setOf(seg.slice(i + 1, close));
    if (c === '*') { if (pieces.at(-1) !== '*') pieces.push('*'); }
    else if (c === '?') pieces.push(() => true);
    else if (set) { pieces.push(set); i = close; }
    else pieces.push((x) => x === c);
  }
  return (name) => {
    // The latest `*` takes one more character whenever what follows it does not fit; an earlier one never has to be tried again.
    let at = 0, star = -1, taken = 0;
    for (let i = 0; i < name.length;) {
      const piece = pieces[at];
      if (piece === '*') { star = at++; taken = i; }
      else if (piece?.(name[i])) { at++; i++; }
      else if (star !== -1) { at = star + 1; i = ++taken; }
      else return false;
    }
    if (pieces[at] === '*') at++;
    return at === pieces.length;
  };
}

/** Matches path SEGMENTS: `**` spans folders, `*` and `?` never cross a slash
* (unlike Bash subject globs). A leading `/` or `./` anchors at the owning folder,
* which is already the case, so it is dropped. */
function pathMatches(relPosix: string, glob: string): boolean {
  return expandBraces(glob).some(g => pathMatchesOne(relPosix, g.replace(/^\.?\//, '')));
}

function pathMatchesOne(relPosix: string, glob: string): boolean {
  // Backslashes have no single safe reading; readRule reports such a glob.
  if (!glob || glob.includes('\\') || glob.includes('//')) return false;
  const pattern = glob.split('/');
  const parts = relPosix.split('/');
  if (pattern.some(p => !p || (p.includes('**') && p !== '**'))) return false;
  const segments = pattern.map(p => (p === '**' ? null : segmentMatcher(p)));
  const memo = new Map<string, boolean>();
  const visit = (i: number, j: number): boolean => {
    const key = `${i}:${j}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let yes = false;
    if (i === pattern.length) yes = j === parts.length;
    else if (pattern[i] === '**') yes = visit(i + 1, j) || (j < parts.length && visit(i, j + 1));
    else if (j < parts.length) yes = segments[i]!(parts[j]) && visit(i + 1, j + 1);
    memo.set(key, yes);
    return yes;
  };
  return visit(0, 0);
}

/** One YAML scalar as a glob (a trailing comment is not part of it), or null when it cannot be read. */
function readScalar(rawValue: string): string | null {
  let value: string;
  if (rawValue.startsWith('"')) {
    const quoted = rawValue.match(/^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/);
    if (!quoted) return null;
    try { value = JSON.parse(quoted[1]); } catch { return null; }
  } else if (rawValue.startsWith("'")) {
    const quoted = rawValue.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/);
    if (!quoted) return null;
    value = quoted[1].replace(/''/g, "'");
  } else {
    value = rawValue.replace(/\s+#.*$/, '').trim();
    // Only a LEADING [ or { is YAML flow syntax; inside a value they are glob characters.
    if (/^[\[{]/.test(value) || /["']/.test(value) || /:\s*$/.test(value)) return null;
  }
  return value.includes('\\') ? null : value;
}

/** The entries of a `paths:` written on one line: a single value or a `[a, "b"]` list. */
function inlineItems(text: string): string[] {
  const list = text.match(/^\[(.*)\]\s*(?:#.*)?$/);
  if (!list) return [text];
  const items = list[1].match(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,"'\s][^,]*/g) ?? [];
  return items.map((item) => item.trim());
}

/** A rule with no `paths:` is SKIPPED, not global: an eager rule rides every turn. */
async function readRule(file: string): Promise<{ globs: string[]; body: string } | null> {
  let raw: string;
  try { raw = await fs.promises.readFile(file, 'utf8'); } catch { return null; }
  if (!raw.startsWith('---')) return null;
  const end = raw.indexOf('\n---', 3);
  if (end === -1) return null;
  const front = raw.slice(3, end);
  const afterFence = raw.indexOf('\n', end + 1);
  const body = (afterFence === -1 ? '' : raw.slice(afterFence + 1)).trim();
  if (!body) return null;

  // Parse the paths list as YAML scalars (a trailing comment is not part of the
  // glob). Malformed entries are ignored, never thrown.
  const globs: string[] = [];
  const skipped: string[] = [];
  let inPaths = false;
  let itemIndent: number | undefined;
  const add = (rawValue: string): void => {
    const value = readScalar(rawValue);
    if (value === null) skipped.push(rawValue);
    else if (value) globs.push(value);
  };
  for (const line of front.split('\n')) {
    if (/^paths:\s*(?:#.*)?$/.test(line)) { inPaths = true; itemIndent = undefined; continue; }
    const inline = line.match(/^paths:[ \t]+(.+?)\s*$/);
    if (inline) { inPaths = false; inlineItems(inline[1]).forEach(add); continue; }
    if (!inPaths) continue;
    if (/^\S/.test(line)) { inPaths = false; continue; }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const item = line.match(/^( +)-\s+(.+?)\s*$/);
    // `paths:` is a FLAT list: stop at any nested or misindented child.
    if (!item || (itemIndent !== undefined && item[1].length !== itemIndent)) {
      inPaths = false;
      continue;
    }
    if (itemIndent === undefined) itemIndent = item[1].length;
    add(item[2].trim());
  }
  // Log unreadable patterns, or the author wonders why the rule is ignored.
  if (skipped.length || (!globs.length && /^paths:/m.test(front))) log('WARN', 'PathTriggers', 'rule path pattern not understood; it will not match', { file, patterns: skipped });
  return globs.length ? { globs, body } : null;
}

interface OwnedRule { owner: string; file: string; globs: string[]; trigger: PathTrigger }

async function findRules(cwd: string): Promise<OwnedRule[]> {
  // Rules belong only to the nearest Git project; .git can be a file (linked worktree).
  const owners: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    owners.unshift(dir);
    if (await exists(path.join(dir, '.git'))) break;
    if (path.dirname(dir) === dir) {
      owners.splice(0, owners.length - 1); // no Git project: cwd's own rules only
      break;
    }
  }
  const out: OwnedRule[] = [];
  const seen = new Set<string>();
  for (const owner of owners) {
    const dir = path.join(owner, '.claude', 'rules');
    let files: string[];
    try { files = (await fs.promises.readdir(dir)).filter(f => f.endsWith('.md')); } catch { continue; }
    for (const f of files.sort()) {
      const file = path.join(dir, f);
      const parsed = await readRule(file);
      if (!parsed) continue;
      // realpath catches symlinks, dev/inode hardlinks: one body per physical rule.
      let identity: string;
      try {
        const canonical = await fs.promises.realpath(file);
        const stat = await fs.promises.stat(file);
        identity = stat.ino ? `${stat.dev}:${stat.ino}` : canonical;
      } catch { identity = file; }
      if (seen.has(identity)) continue;
      seen.add(identity);
      out.push({ owner, file, globs: parsed.globs,
        trigger: { id: `rule:${file}`, source: path.relative(cwd, file), body: parsed.body } });
    }
  }
  return out;
}

export async function buildTriggerIndex(cwd: string): Promise<TriggerIndex> {
  const nested = new NestedInstructions(path.resolve(cwd));
  const rules = await findRules(cwd);

  return {
    rules: rules.map((r) => ({ path: r.file, globs: r.globs })),
    async prepare(touchedPaths) {
      await Promise.all(touchedPaths.map((p) => nested.lookAlong(path.resolve(cwd, p))));
    },
    match(touchedPath: string): PathTrigger[] {
      const abs = path.resolve(cwd, touchedPath);
      // Globs are relative to the folder that OWNS the rule; outside it never matches.
      const matchedRules = rules.filter(r => {
        const rel = path.relative(r.owner, abs).split(path.sep).join('/');
        return rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel)
          && r.globs.some(g => pathMatches(rel, g));
      }).map(r => r.trigger);

      // Rules first: a nested instruction file is more specific, so it reads last.
      return [...matchedRules, ...nested.along(abs)];
    },
  };
}
