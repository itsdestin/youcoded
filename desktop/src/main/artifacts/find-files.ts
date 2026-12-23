// The "@" file list in the message box (fs:find-files): file NAMES under the chat's folder, filtered as you type.
// Two bundled ripgrep processes, one listing and one filtering, so a huge folder is never walked on this thread.
// Listing honours ignore files (also outside git) and never enters hidden or dependency folders.
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StringDecoder } from 'string_decoder';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { isSuggestable, rankFiles, MENTION_SKIP_DIRS, MENTION_LIMIT } from '../../shared/file-mention';
import { CREDENTIAL_EXCLUDE_GLOBS, isCredentialPath } from '../harness/tools/credential-paths';
import { resolveRgPath } from '../harness/tools/grep';

export interface FileFindResult {
  ok: boolean;
  /** Relative to the folder, "/" separators, best match first. */
  files: string[];
  /** More files matched, or the folder was too big to finish. */
  truncated: boolean;
}

/** Matching names kept for ranking. */
const MATCH_CAP = 2000;
/** A home folder can hold millions of files; show what was found by then. */
const TIME_MS = 2500;
/** With nothing typed yet, only the top of the folder. */
const EMPTY_DEPTH = '2';

const NONE: FileFindResult = { ok: false, files: [], truncated: false };

export async function findFiles(folder: unknown, query: unknown, opts: { timeMs?: number } = {}): Promise<FileFindResult> {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || typeof query !== 'string' || query.length > 100 || /[\r\n\0]/.test(query)) return NONE;
  const isDir = await fs.promises.stat(folder).then((s) => s.isDirectory(), () => false);
  if (!isDir) return NONE;

  const listArgs = [
    '--files', '--no-config', '--no-require-git', '--path-separator', '/', '--glob-case-insensitive',
    ...MENTION_SKIP_DIRS.flatMap((d) => ['--glob', `!${d}`]),
    ...CREDENTIAL_EXCLUDE_GLOBS.flatMap((g) => ['--glob', g]),
    ...(query ? [] : ['--max-depth', EMPTY_DEPTH]),
  ];

  const found = await new Promise<{ lines: string[]; cut: boolean } | null>((resolve) => {
    let list: ChildProcess;
    let filter: ChildProcess | null = null;
    try {
      const rg = resolveRgPath();
      list = spawn(rg, listArgs, { cwd: folder, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      // --line-buffered: what it already matched is not lost if the listing is cut off.
      if (query) filter = spawn(rg, ['--no-config', '--line-buffered', '-i', '-F', '--', query], { cwd: folder, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { resolve(null); return; }

    const lines: string[] = [];
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let cut = false;
    let done = false;
    const finish = (failed = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(backstop);
      list.kill('SIGKILL');
      filter?.kill('SIGKILL');
      resolve(failed ? null : { lines, cut });
    };
    // Stop listing and let the filter drain what it has.
    const timer = setTimeout(() => { cut = true; list.kill('SIGKILL'); if (!filter) finish(); }, opts.timeMs ?? TIME_MS);
    const backstop = setTimeout(() => { cut = true; finish(); }, (opts.timeMs ?? TIME_MS) + 1000);

    const out = filter ?? list;
    list.on('error', () => finish(true));
    out.on('error', () => finish(true));
    if (filter) {
      // Killing either end mid-stream breaks the pipe; that is how a capped search stops.
      filter.stdin!.on('error', () => { /* benign: the filter was stopped on purpose */ });
      list.stdout!.pipe(filter.stdin!);
    }
    out.stdout!.on('data', (d: Buffer) => {
      buffer += decoder.write(d);
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        lines.push(line);
        if (lines.length >= MATCH_CAP) { cut = true; finish(); return; }
      }
    });
    out.on('close', () => finish());
  });
  if (!found) return NONE;

  // The filter matched whole lines, which are already folder-relative.
  const usable = found.lines.map((l) => l.replace(/^\.\//, '')).filter(isSuggestable);
  const home = canonicalize(os.homedir(), null);
  // Home-anchored credential places, judged only on what could be shown.
  const ranked = rankFiles(usable, query, MENTION_LIMIT * 2)
    .filter((rel) => !isCredentialPath(canonicalize(path.join(folder, rel), null), home))
    .slice(0, MENTION_LIMIT);
  return { ok: true, files: ranked, truncated: found.cut || usable.length > ranked.length };
}
