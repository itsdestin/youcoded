import { promises as fs } from 'fs';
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
}

// `note` is shown to the person; the fitter's bracketed notices address the model,
// so they are summarized, never copied.
const LEFT_OUT = 'Left out — too long for this model';
const SHORTENED = 'Shortened to fit this model';
function shortenedNote(fittedText: string): string {
  const outline = /(\d+) of (\d+) sections above are shown as/.exec(fittedText);
  return outline ? `${SHORTENED} · ${outline[1]} of ${outline[2]} sections shortened` : SHORTENED;
}

export function renderProjectInstructionFiles(files: readonly ProjectInstructionFile[]): string | null {
  const parts = files.filter(f => f.text).map(f => f.unwrapped
    ? f.text
    : `<project-instructions source="${files.length === 1 ? f.name : f.path}">\n${f.text}\n</project-instructions>`);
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
  const sources: Array<{ path: string; name: string; full: string; notUsed?: string }> = [];
  const seen = new Set<string>();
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
  const wrappers = sources.reduce((n, s) => n + `<project-instructions source="${sources.length === 1 ? s.name : s.path}">\n\n</project-instructions>`.length, 0)
    + Math.max(0, sources.length - 1) * 2;
  const notices = sources.map(s => `[Read ${s.path}: shortened.]`);
  const omitted = (text: string | null): ProjectInstructionFile[] => sources.map((source, i) => ({
    ...source, text: i === 0 ? (text ?? '') : '', truncated: true,
    note: LEFT_OUT,
    ...(i === 0 && text ? { unwrapped: true } : {}),
  }));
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
  return fittedFiles;
}
