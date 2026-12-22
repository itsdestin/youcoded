import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fitProjectInstructions } from './injection-budget';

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
  const sources: Array<{ path: string; name: string; full: string; notUsed?: string; scope?: 'user' }> = [];
  const seen = new Set<string>();
  // Shown in the pop-up but sending nothing: an empty or unreadable every-project file.
  const silent: ProjectInstructionFile[] = [];
  // First, so it reads as the broadest and yields room to every project file. Not for evaluator fixtures.
  if (!fixtureBoundary) {
    const file = everyProjectInstructionsPath();
    const own = { path: file, name: 'CLAUDE.md', scope: 'user' as const };
    try {
      const full = await fs.readFile(file, 'utf8');
      // A home-folder CLAUDE.md that links here must not load a second time.
      seen.add(await fs.realpath(file).catch(() => file));
      if (full.trim()) sources.push({ ...own, full });
      else silent.push({ ...own, full, text: '', truncated: false });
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
        sources.push({ path: file, name, full, ...(otherExists ? { notUsed: 'CLAUDE.md' } : {}) });
        seen.add(identity);
      }
      break;
    }
  }
  // Count every byte of the final text; no empty per-file wrappers.
  const budget = Math.max(0, Math.floor(budgetTokens * 4));
  const sole = sources.filter(s => s.scope !== 'user').length === 1;
  const wrappers = sources.reduce((n, s) => n + `${openTag(s, sole)}\n\n${closeTag(s)}`.length, 0)
    + Math.max(0, sources.length - 1) * 2;
  const notices = sources.map(s => `[Read ${s.path}: shortened.]`);
  const omitted = (text: string | null): ProjectInstructionFile[] => [...silent, ...sources.map((source, i) => ({
    ...source, text: i === 0 ? (text ?? '') : '', truncated: true,
    note: LEFT_OUT,
    ...(i === 0 && text ? { unwrapped: true } : {}),
  }))];
  if (wrappers + notices.reduce((n, s) => n + s.length, 0) > budget) {
    const detailed = `[Project instructions omitted. Read ${sources.map(s => s.path).join(', ')}.]`;
    const brief = '[Project instructions omitted.]';
    return omitted(detailed.length <= budget ? detailed : brief.length <= budget ? brief : null);
  }
  // Nearest file gets space first, broader ones get what is left (the owner's
  // choice). Waiting files keep their one-line "Read <path>" notice. Output order
  // stays broad to narrow.
  let remaining = budget - wrappers;
  const fittedFiles: ProjectInstructionFile[] = new Array(sources.length);
  for (let index = sources.length - 1; index >= 0; index--) {
    const source = sources[index];
    const reserved = notices.slice(0, index).reduce((n, s) => n + s.length, 0);
    const share = Math.max(notices[index].length, remaining - reserved);
    const fitted = fitProjectInstructions(source.full, Math.floor(share / 4), source.path);
    const text = fitted.text.length <= share ? fitted.text : notices[index];
    const truncated = fitted.truncated || text !== source.full;
    remaining -= text.length;
    fittedFiles[index] = { ...source, text, truncated,
      ...(truncated ? { note: text === notices[index] ? LEFT_OUT : shortenedNote(text) } : {}) };
  }
  return [...silent, ...fittedFiles];
}
