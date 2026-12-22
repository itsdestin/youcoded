// Bundled ripgrep (@vscode/ripgrep) — deterministic cross-platform search.
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { defineTool, SEARCH_TIMEOUT_MS } from './registry';
import { resolveP, toPosix, shellCwdMissHint } from './guards';
import { CREDENTIAL_EXCLUDE_GLOBS } from './credential-paths';
import type { ResultBounds } from './types';
import { canRunPrograms } from '../../headless/host-bridge';
import { inProcessSearch } from './in-process-search';

/** Loaded lazily: `@vscode/ripgrep` throws at IMPORT on a platform it has no build for
 *  (Android ships its own rg via YOUCODED_RG_PATH). */
function bundledRgPath(): string {
  if (process.env.YOUCODED_RG_PATH) return process.env.YOUCODED_RG_PATH;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded only where it has a build
  return (require('@vscode/ripgrep') as { rgPath: string }).rgPath;
}

/** The ripgrep the tool spawns. In the packaged app `rgPath` points INSIDE app.asar, a file,
 *  so spawn() throws ENOTDIR: prefer the app.asar.unpacked sibling. */
export function resolveRgPath(raw: string = bundledRgPath()): string {
  const unpacked = raw.replace(/app\.asar(?!\.unpacked)([/\\])/, `app.asar.unpacked$1`);
  if (unpacked !== raw && fs.existsSync(unpacked)) return unpacked;
  return raw;
}

/** Failure message from what ripgrep ACTUALLY said: never bolt a guessed cause ("check the
 *  regex") onto an IO error. */
export function grepErrorMessage(stderr: string, resolvedPath: string, cwd: string): string {
  const raw = stderr.trim() || 'ripgrep error';
  if (/regex parse error|error: (unclosed|repetition|unrecognized)/i.test(stderr)) {
    return `Grep failed: ${raw}. Check the regex syntax.`;
  }
  if (/unrecognized file type/i.test(stderr)) {
    // rg owns the list of type names: quote it.
    return `Grep failed: ${raw}. \`type\` must be one of ripgrep's built-in type names (e.g. ts, js, py, rust, md); use \`glob\` (e.g. "*.myext") for anything else.`;
  }
  if (/No such file or directory|IO error for operation/i.test(stderr)) {
    // toPosix on resolvedPath (built by Node; the model may act on it) but not on cwd, which the
    // person recognizes in its native spelling.
    return `Grep failed: ${toPosix(resolvedPath)} does not exist. Paths resolve from the workspace root (${cwd}); pass a path relative to it, or omit \`path\` to search the whole workspace.`;
  }
  return `Grep failed: ${raw}`;
}

const MAX_COUNT = 500;

/** Files that hit `--max-count`, so their results are silently short. Per mode: in
 *  files_with_matches the cap cannot bind. `singleFile`: rg omits the filename column for a
 *  single-file target, so the line number would be read as the filename. */
export function filesAtMaxCount(out: string, mode: string, maxCount = MAX_COUNT, singleFile?: string): string[] {
  if (mode === 'files_with_matches') return [];
  const perFile = new Map<string, number>();
  for (const line of out.split('\n')) {
    if (!line) continue;
    if (singleFile) {
      if (mode === 'count') {
        const n = Number(line);
        if (Number.isFinite(n)) perFile.set(singleFile, n);
      } else {
        perFile.set(singleFile, (perFile.get(singleFile) ?? 0) + 1);
      }
      continue;
    }
    if (mode === 'count') {
      const at = line.lastIndexOf(':');
      if (at === -1) continue;
      const n = Number(line.slice(at + 1));
      if (Number.isFinite(n)) perFile.set(line.slice(0, at), n);
    } else {
      // The filename ends at the first ":<digits>:", not the first colon (C:/ paths).
      const m = /^(.+?):\d+:/.exec(line);
      if (!m) continue;
      const f = m[1];
      perFile.set(f, (perFile.get(f) ?? 0) + 1);
    }
  }
  return [...perFile.entries()].filter(([, n]) => n >= maxCount).map(([f]) => f);
}

// Content mode is capped by MATCH COUNT, not head+tail: silently dropping matches from the
// middle lets the model believe it saw every occurrence.
const MAX_CONTENT_MATCHES = 100;
// Under the pipeline's `maxLines: 250`, so this context-preserving cut wins over the generic
// middle elision when -C is heavy.
const CONTENT_LINE_SAFETY = 200;

/** Classifies one content-mode line. rg runs with `--null`, so it is `path\0N:text` (match) or
 *  `path\0N-text` (context): no regex can find the line number inside an arbitrary path.
 *  "--" separates context groups. Single-file targets print no path. */
function classifyContentLine(line: string, singleFile?: string): 'match' | 'context' | 'separator' | 'other' {
  if (line === '--') return 'separator';
  const nul = line.indexOf('\0');
  const m = nul !== -1 ? /^(\d+)([:-])/.exec(line.slice(nul + 1)) : singleFile ? /^(\d+)([:-])/.exec(line) : null;
  if (!m) return 'other';
  return m[2] === ':' ? 'match' : 'context';
}

/** Restores the normal `path:N:text` / `path-N-text` shape: the NUL is only a parsing aid. */
export function restoreNulPaths(out: string): string {
  return out.replace(/^([^\0\n]*)\0(\d+)([:-])/gm, '$1$3$2$3');
}

export interface ContentCapResult {
  text: string;
  /** Matches actually kept. */
  matchesShown: number;
  /** Matches before capping. A true total only if nothing else trimmed `out` first. */
  matchesTotal: number;
  truncated: boolean;
}

/** Trims content output to `maxMatches` matches. The cut lands only on a match or separator
 *  line, so a kept match keeps its whole context (a merged group may overshoot a little).
 *  CONTENT_LINE_SAFETY stops heavy -C runs first. */
export function capContentMatches(out: string, maxMatches: number, singleFile?: string, maxLines = CONTENT_LINE_SAFETY): ContentCapResult {
  const lines = out.split('\n');
  let matchesTotal = 0;
  for (const line of lines) if (classifyContentLine(line, singleFile) === 'match') matchesTotal++;
  // Both conditions: few matches with heavy context can still exceed the line margin.
  if (matchesTotal <= maxMatches && lines.length <= maxLines) {
    return { text: out, matchesShown: matchesTotal, matchesTotal, truncated: false };
  }
  const kept: string[] = [];
  let matchesShown = 0;
  for (const line of lines) {
    const kind = classifyContentLine(line, singleFile);
    if (kind === 'match' || kind === 'separator') {
      // Only a match/separator line can END the kept region.
      if (matchesShown >= maxMatches || kept.length >= maxLines) break;
      if (kind === 'match') matchesShown++;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), matchesShown, matchesTotal, truncated: true };
}

export const GrepTool = defineTool({
  name: 'Grep',
  description:
    'Search file contents with a regex (ripgrep). output_mode: "content" (matching lines), "files_with_matches" (default), or "count". ' +
    // State the limit up front.
    'In "content" mode, output stops after the first 100 matches (fewer or more for a small or very large context window; each with its full requested ' +
    'context, never cut short) — narrow the pattern, add a `glob` filter, or use output_mode: "count" for an exhaustive total.',
  // For small local models.
  shortDescription: 'Search file contents with a regular expression.',
  // `path` is worded like Glob's so models do not infer a difference. -A/-B/-C and the flags
  // below mirror Claude Code's names.
  inputSchema: z.object({
    pattern: z.string().describe('Regular expression pattern to search for in file contents (Rust regex syntax, via ripgrep).'),
    path: z.string().optional().describe('The directory to search in (relative to the working directory). Defaults to the current directory.'),
    glob: z.string().optional().describe('Filter files, e.g. "*.ts"'),
    output_mode: z
      .enum(['content', 'files_with_matches', 'count'])
      .optional()
      .describe('"content" prints matching lines, "files_with_matches" (default) lists file paths only, "count" reports an exhaustive match total per file.'),
    '-A': z.number().int().nonnegative().optional().describe('Number of lines of context to show AFTER each match (like ripgrep/grep -A). Only affects output_mode: "content".'),
    '-B': z.number().int().nonnegative().optional().describe('Number of lines of context to show BEFORE each match (like ripgrep/grep -B). Only affects output_mode: "content".'),
    '-C': z.number().int().nonnegative().optional().describe('Number of lines of context to show before AND after each match (like ripgrep/grep -C). Only affects output_mode: "content".'),
    // Pass-throughs named as Claude Code names them; the strict schema turns a wrong guess into
    // an error rather than a silently case-sensitive search.
    ignore_case: z.boolean().optional().describe('Case-insensitive search (ripgrep -i). Default: case-sensitive.'),
    literal: z.boolean().optional().describe('Treat `pattern` as a fixed string, not a regex (ripgrep -F) — for text containing . ( [ * etc.'),
    type: z.string().min(1).optional().describe('Search only files of this ripgrep type, e.g. "ts", "js", "py", "rust", "md" (ripgrep --type). Use `glob` for anything not in ripgrep\'s built-in type list.'),
    multiline: z.boolean().optional().describe('Let the pattern span lines: `.` also matches a newline (ripgrep -U --multiline-dotall). Default: one line at a time.'),
  }).strict(), // .strict(): an unknown parameter is an error the model can fix, never silently dropped
  // timeoutMs: a search inside a cloud-drive mount can hang for hours.
  caps: { maxChars: 30_000, maxLines: 250, timeoutMs: SEARCH_TIMEOUT_MS, fitsWindow: true },
  // A one-file, many-match content search sets no `bounds` yet still hits maxLines. Same string
  // as `bounds.moreHint` below.
  moreHint: 'narrow the pattern, add a glob filter, or use output_mode: "count"',
  permissionSubject: (a) => a.path ?? '.',
  async execute(args, ctx) {
    const mode = args.output_mode ?? 'files_with_matches';
    const scale = ctx.outputScale ?? 1;
    const headChars = Math.round(24_000 * scale);
    const tailChars = Math.round(6_000 * scale);
    // `--path-separator /` so Windows paths match Glob's. Do NOT hand-rewrite rg's stdout
    // instead: matched text contains backslashes and colons.
    const rgArgs = ['--no-config', '--hidden', '--glob', '!.git', '--path-separator', '/'];
    // Count mode gets no --max-count: its totals must be exhaustive. Only PRINTED output is capped.
    if (mode !== 'count') rgArgs.push('--max-count', String(MAX_COUNT));
    if (mode === 'files_with_matches') rgArgs.push('-l');
    if (mode === 'count') rgArgs.push('--count');
    // --null lets classifyContentLine find the path boundary.
    if (mode === 'content') rgArgs.push('-n', '--null');
    if (args.glob) rgArgs.push('--glob', args.glob);
    // Harmless with --count/-l, so no gating by mode.
    if (args['-C'] != null) rgArgs.push('-C', String(args['-C']));
    if (args['-A'] != null) rgArgs.push('-A', String(args['-A']));
    if (args['-B'] != null) rgArgs.push('-B', String(args['-B']));
    // Added only when set.
    if (args.ignore_case) rgArgs.push('-i');
    if (args.literal) rgArgs.push('-F');
    // One `--type=NAME` token, so a value starting with "-" is never read as a flag. rg
    // validates the name.
    if (args.type) rgArgs.push(`--type=${args.type}`);
    if (args.multiline) rgArgs.push('-U', '--multiline-dotall');
    // Credential-directory exclusions: `--hidden` would let a search of a PARENT of ~/.aws read
    // the secret. Pushed LAST (rg's last matching glob wins) so a caller glob cannot re-include them.
    for (const glob of CREDENTIAL_EXCLUDE_GLOBS) rgArgs.push('--glob', glob);
    // Also named in the error message below.
    const resolvedTarget = resolveP(args.path ?? '.', ctx.cwd);
    // rg echoes the form it is given: pass a relative target so paths match Glob's. Targets
    // outside the workspace stay absolute.
    const rel = path.relative(ctx.cwd, resolvedTarget);
    // For cwd pass NO path: '.' would make rg print "./src/a.ts".
    const searchTarget = rel === '' ? null : (!rel.startsWith('..') && !path.isAbsolute(rel) ? rel : resolvedTarget);
    if (searchTarget !== null) rgArgs.push('--', args.pattern, searchTarget);
    else rgArgs.push('--', args.pattern);
    // For a single-file target rg prints no filename, so supply it. Best-effort stat.
    let singleFileLabel: string | undefined;
    try {
      // toPosix: this label is built by Node, not parsed from rg's output.
      if (fs.statSync(resolvedTarget).isFile()) singleFileLabel = toPosix(searchTarget ?? resolvedTarget);
    } catch {
      /* raced delete or genuinely gone — treat as not-a-single-file */
    }
    return new Promise((resolve) => {
      // Explicit `cwd`, never the Electron main process's own.
      const rgBin = canRunPrograms() ? resolveRgPath() : '(in-app search)';
      // spawn() throws SYNCHRONOUSLY on a non-directory path prefix, before 'error' can attach.
      let child;
      try {
        // stdin 'ignore' is required: with no path argument and a piped stdin, rg searches stdin
        // and hangs forever. iPhone cannot start programs, so in-process-search.ts answers in rg's
        // output shape and everything below is shared.
        child = canRunPrograms()
          ? spawn(rgBin, rgArgs, { cwd: ctx.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
          : inProcessSearch(rgArgs, ctx.cwd);
      } catch (e: any) {
        resolve({ text: `Grep failed: could not start ripgrep (${e?.message ?? e}; rg=${rgBin}; cwd=${ctx.cwd}).`, isError: true });
        return;
      }
      // Count every byte, keep a bounded head + tail, so the reported total is true.
      let head = '';
      let tailBuf = '';
      let totalChars = 0;
      let err = '';
      // See bash.ts: chunk-by-chunk String() splits multi-byte characters.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        const s = String(d);
        totalChars += s.length;
        if (head.length < headChars) head += s;
        else tailBuf = (tailBuf + s).slice(-tailChars);
      });
      child.stderr.on('data', (d) => {
        err += String(d);
      });
      const onAbort = () => child.kill('SIGKILL');
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      // Report a spawn failure with the cwd used.
      child.on('error', (e) => {
        ctx.signal.removeEventListener('abort', onAbort);
        resolve({ text: `Grep failed: could not start ripgrep (${e.message}; cwd=${ctx.cwd}).`, isError: true });
      });
      child.on('close', (code) => {
        ctx.signal.removeEventListener('abort', onAbort);
        // An aborted rg exits with null: report cancellation, not partial success.
        if (ctx.signal.aborted) {
          resolve({ text: 'Canceled: the user interrupted this search.', isError: true });
          return;
        }
        // rg exit 1 = no matches, 2 = error. It also exits 2 for one unreadable folder while
        // printing real matches, so fail only when nothing was printed.
        if (code === 2 && totalChars === 0) {
          let msg = grepErrorMessage(err, resolvedTarget, ctx.cwd);
          // Only when rg says the path is missing: a regex error has nothing to do with cwd.
          if (/No such file or directory|IO error for operation/i.test(err)) {
            const hint = shellCwdMissHint(args.path ?? '.', ctx, (p) => fs.existsSync(p));
            msg += hint;
          }
          resolve({ text: msg, isError: true });
          return;
        }
        // Compare against the UNTRIMMED buffers: rg's trailing newline would otherwise fake a
        // truncation on every result.
        const joined = tailBuf ? `${head}\n[...]\n${tailBuf}` : head;
        const dropped = totalChars > joined.length;
        // rawOut keeps the NULs for counting.
        const rawOut = joined.trim();
        const out = mode === 'content' ? restoreNulPaths(rawOut) : rawOut;
        // Count mode is exhaustive; only content mode needs the --max-count disclosure.
        const capped = mode === 'count' ? [] : filesAtMaxCount(out, mode, MAX_COUNT, singleFileLabel);
        if (!out) {
          resolve({ text: 'No matches found.' });
          return;
        }

        // Content mode is also capped by match count, after the --max-count check above.
        let displayText = out;
        let matchBounds: ResultBounds | undefined;
        if (mode === 'content') {
          // The floors keep a small model's search useful; both stay under the pipeline's line cap.
          const capResult = capContentMatches(rawOut, Math.max(20, Math.round(MAX_CONTENT_MATCHES * scale)), singleFileLabel,
            Math.max(24, Math.round(CONTENT_LINE_SAFETY * scale)));
          if (capResult.truncated) {
            displayText = restoreNulPaths(capResult.text);
            matchBounds = {
              shown: capResult.matchesShown,
              // An exact total only when neither the capture buffer nor --max-count already trimmed;
              // otherwise matchesTotal is just a floor.
              total: !dropped && capped.length === 0 ? capResult.matchesTotal : null,
              unit: 'matches',
              moreHint: 'narrow the pattern, add a glob filter, or use output_mode: "count"',
            };
          }
        }

        resolve({
          text: capped.length
            ? `${displayText}\n\nNote: these files hit the ${MAX_COUNT}-matches-per-file limit and have more: ${capped.join(', ')}`
            : displayText,
          // The match-count cap wins over the char-drop bounds when both apply.
          bounds:
            matchBounds ??
            (dropped
              ? {
                  // Minus the "\n[...]\n" separator, which is not rg output.
                  shown: out.length - 7,
                  total: totalChars,
                  unit: 'chars' as const,
                  moreHint: 'narrow the pattern, add a glob filter, or use output_mode: "count"',
                }
              : undefined),
        });
      });
    });
  },
});
