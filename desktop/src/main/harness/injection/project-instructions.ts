import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fitProjectInstructions } from './injection-budget';
import { expandImports, importRoots } from './instruction-imports';
import type { ProjectInstructionSummary, SkippedImport } from '../../../shared/project-instruction-summary';

export interface ProjectInstructionFile {
  path: string;
  name: string;
  full: string;
  text: string;
  truncated: boolean;
  note?: string;
  /** A chain-wide omission notice is plain text, not a pretend file body. */
  unwrapped?: boolean;
  /** An unused second instructions file in the same folder (AGENTS.md wins), shown so
  *  a dropped file is never silent. */
  notUsed?: string;
  /** The person's own every-project file, not one from the chat's folders. */
  scope?: 'user';
  /** The every-project file is there but could not be read (error code); nothing of it was sent. */
  unreadable?: string;
  /** This file was pulled in by an `@` line in that one. */
  importedBy?: string;
  /** `@` lines in this file that were left out, and why. */
  skippedImports?: SkippedImport[];
}

/** The file a chat's folders end on: what the older one-file summary and a bare "open" mean. */
export function nearestInstructionFile(files: readonly ProjectInstructionFile[]): ProjectInstructionFile | undefined {
  return files.filter((f) => !f.importedBy).at(-1);
}

/** The pop-up's record of what was captured: paths and flags, never bodies. The every-project file is told
 *  apart here because it belongs to the Global tab. */
export function instructionSummaries(captured: readonly ProjectInstructionFile[]) {
  const summary = (f: ProjectInstructionFile): ProjectInstructionSummary => ({
    path: f.path, truncated: f.truncated, note: f.note ?? null,
    ...(f.notUsed ? { notUsed: f.notUsed } : {}),
    ...(f.importedBy ? { importedBy: f.importedBy } : {}),
    ...(f.skippedImports?.length ? { skippedImports: f.skippedImports } : {}),
  });
  const files = captured.filter((f) => f.scope !== 'user');
  const mine = captured.filter((f) => f.scope === 'user');
  const own = mine[0];
  const nearest = nearestInstructionFile(files);
  return {
    projectInstructions: nearest ? { path: nearest.path, truncated: nearest.truncated, note: nearest.note ?? null } : null,
    projectInstructionFiles: files.map(summary),
    userInstructions: own ? { path: own.path, truncated: own.truncated, note: own.note ?? null, ...(own.unreadable ? { unreadable: true } : {}) } : null,
    // A list only when there is more than the one file to show.
    ...(mine.length > 1 || own?.skippedImports?.length ? { globalInstructionFiles: mine.map(summary) } : {}),
  };
}

/** The every-project instructions file, shared with Claude Code. */
export function everyProjectInstructionsPath(): string {
  return path.join(os.homedir(), '.claude', 'CLAUDE.md');
}

function openTag(f: { scope?: 'user'; name: string; path: string }, soleProjectFile: boolean): string {
  // A different tag, with the full path: a bare "CLAUDE.md" would read as this project's own.
  return f.scope === 'user'
    ? `<user-instructions source="${f.path}">`
    : `<project-instructions source="${soleProjectFile ? f.name : f.path}">`;
}
const closeTag = (f: { scope?: 'user' }) => (f.scope === 'user' ? '</user-instructions>' : '</project-instructions>');

// `note` is shown to the person; the fitter's bracketed notices address the model,
// so they are summarized, never copied.
const LEFT_OUT = 'Left out — too long for this model';
const SHORTENED = 'Shortened to fit this model';
function shortenedNote(fittedText: string): string {
  const outline = /(\d+) of (\d+) sections above are shown as/.exec(fittedText);
  return outline ? `${SHORTENED} · ${outline[1]} of ${outline[2]} sections shortened` : SHORTENED;
}

export function renderProjectInstructionFiles(files: readonly ProjectInstructionFile[]): string | null {
  const sole = files.filter(f => f.scope !== 'user').length === 1;
  const parts = files.filter(f => f.text).map(f => f.unwrapped
    ? f.text
    : `${openTag(f, sole)}\n${f.text}\n${closeTag(f)}`);
  return parts.length ? parts.join('\n\n') : null;
}

/** Discovery runs at session startup. Git boundaries do not stop ancestry. */
export async function prepareProjectInstructions(cwd: string, budgetTokens: number, fixtureBoundary?: string): Promise<ProjectInstructionFile[]> {
  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  for (;;) {
    dirs.unshift(dir);
    // Evaluator only: fixtures must not inherit real machine instructions.
    if (fixtureBoundary && dir === path.resolve(fixtureBoundary)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  type Source = Pick<ProjectInstructionFile, 'path' | 'name' | 'full' | 'notUsed' | 'scope' | 'importedBy' | 'skippedImports'>;
  const chain: Source[] = [];
  // A folder's unused CLAUDE.md, by real path: an import may bring it in after all.
  const unused = new Map<Source, string>();
  const seen = new Set<string>();
  // Shown in the pop-up but sending nothing: an unreadable every-project file. An empty one counts as none.
  const silent: ProjectInstructionFile[] = [];
  // First, so it reads as the broadest and yields room to every project file. Not for evaluator fixtures.
  if (!fixtureBoundary) {
    const file = everyProjectInstructionsPath();
    const own = { path: file, name: 'CLAUDE.md', scope: 'user' as const };
    try {
      const full = await fs.readFile(file, 'utf8');
      // A home-folder CLAUDE.md that links here must not load a second time.
      seen.add(await fs.realpath(file).catch(() => file));
      if (full.trim()) chain.push({ ...own, full });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      if (code !== 'ENOENT') silent.push({ ...own, full: '', text: '', truncated: false, unreadable: code });
    }
  }
  for (const folder of dirs) {
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const file = path.join(folder, name);
      let full: string;
      try { full = await fs.readFile(file, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        // An unreadable preferred file is not permission to silently switch sources.
        break;
      }
      // Symlink aliases must not load twice. Canonicalize identity only.
      let identity: string;
      try { identity = await fs.realpath(file); }
      catch { identity = file; } // If it disappeared after reading, preserve the captured text.
      if (!seen.has(identity)) {
        // One file per folder, so record the ignored one.
        const other = name === 'AGENTS.md' ? path.join(folder, 'CLAUDE.md') : null;
        const otherExists = other ? await fs.access(other).then(() => true, () => false) : false;
        const source: Source = { path: file, name, full, ...(otherExists ? { notUsed: 'CLAUDE.md' } : {}) };
        chain.push(source);
        if (otherExists) unused.set(source, await fs.realpath(other!).catch(() => other!));
        seen.add(identity);
      }
      break;
    }
  }
  // `@` imports, after every chain file is marked seen so none is sent twice. Each follows the file that
  // asked, as Claude Code lays them out.
  const sources: Source[] = [];
  const families: Source[][] = [];
  for (const source of chain) {
    const user = source.scope === 'user';
    const { files, skipped } = await expandImports(source, { trusted: user, roots: user ? [] : await importRoots(cwd, source.path), seen });
    if (skipped.length) source.skippedImports = skipped;
    const family = [source, ...files.map((f): Source => ({
      path: f.path, name: path.basename(f.path), full: f.full, importedBy: f.importedBy,
      ...(user ? { scope: 'user' as const } : {}),
      ...(f.skipped.length ? { skippedImports: f.skipped } : {}),
    }))];
    families.push(family);
    sources.push(...family);
  }
  for (const [source, other] of unused) if (seen.has(other)) delete source.notUsed;
  // Count every byte of the final text; no empty per-file wrappers.
  const budget = Math.max(0, Math.floor(budgetTokens * 4));
  const sole = sources.filter(s => s.scope !== 'user').length === 1;
  const wrapper = (s: Source) => `${openTag(s, sole)}\n\n${closeTag(s)}`.length + 2;
  const notices = sources.map(s => `[Read ${s.path}: shortened.]`);
  const omitted = (text: string | null): ProjectInstructionFile[] => [...silent, ...sources.map((source, i) => ({
    ...source, text: i === 0 ? (text ?? '') : '', truncated: true,
    note: LEFT_OUT,
    ...(i === 0 && text ? { unwrapped: true } : {}),
  }))];
  // Nearest folder gets space first, broader ones get what is left (the owner's choice), and within one the
  // file itself comes before what it imports.
  const order = [...families].reverse().flat().map((s) => sources.indexOf(s));
  const overhead = (i: number) => wrapper(sources[i]) + notices[i].length;
  // The files the chat's folders name must all be announceable; imports join while there is room.
  let needed = chain.reduce((n, s) => n + overhead(sources.indexOf(s)), -2);
  // Held back for the words of those files, so the notices of many imports never crowd them out. At most half the
  // budget: a huge file is shortened either way, and its imports should still be named.
  const theirWords = Math.min(budget / 2, chain.reduce((n, s) => n + Math.max(0, s.full.length - notices[sources.indexOf(s)].length), 0));
  const kept = order.filter((i) => {
    if (!sources[i].importedBy) return true;
    if (needed + theirWords + overhead(i) > budget) return false;
    needed += overhead(i);
    return true;
  });
  if (needed > budget) {
    const detailed = `[Project instructions omitted. Read ${chain.map(s => s.path).join(', ')}.]`;
    const brief = '[Project instructions omitted.]';
    return omitted(detailed.length <= budget ? detailed : brief.length <= budget ? brief : null);
  }
  // Waiting files keep their one-line "Read <path>" notice. Output order stays broad to narrow.
  let remaining = budget - kept.reduce((n, i) => n + wrapper(sources[i]), -2);
  // An import with no room for even its notice is left out, and the pop-up says so.
  const fittedFiles: ProjectInstructionFile[] = sources.map((source) => ({ ...source, text: '', truncated: true, note: LEFT_OUT }));
  for (let at = 0; at < kept.length; at++) {
    const index = kept[at];
    const source = sources[index];
    const reserved = kept.slice(at + 1).reduce((n, i) => n + notices[i].length, 0);
    const share = Math.max(notices[index].length, remaining - reserved);
    // Not rounded down to whole tokens: a file that fits its share exactly would lose its last characters.
    const fitted = fitProjectInstructions(source.full, share / 4, source.path);
    const text = fitted.text.length <= share ? fitted.text : notices[index];
    const truncated = fitted.truncated || text !== source.full;
    remaining -= text.length;
    fittedFiles[index] = { ...source, text, truncated,
      ...(truncated ? { note: text === notices[index] ? LEFT_OUT : shortenedNote(text) } : {}) };
  }
  return [...silent, ...fittedFiles];
}
