// Dedicated tool, not shell (small models butcher quoting). Recursive walk, newest first like
// Claude Code's.
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { defineTool, SEARCH_TIMEOUT_MS } from './registry';
import { fileGlobMatcher, MAX_GLOB_PATTERN } from './file-glob';
import { cost } from '../../../shared/work-limit';
import { resolveP, toPosix, shellCwdMissHint } from './guards';

// venv and __pycache__ hold thousands of files that are never hand-written source.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'venv', '__pycache__']);
/** How many matches we RETURN. */
const RESULT_LIMIT = 2_000;
/** Cap on matches held while walking: a runaway guard. */
const WALK_CEILING = 50_000;
/** Date lookups in flight at once. One at a time was 90% of a large search's time. */
const STAT_BATCH = 64;

// The matcher is file-glob.ts. Nested braces are refused out loud by hasNestedBrace rather
// than silently matching nothing.

/** True for a nested brace group like "{a,{b,c}}", which the matcher cannot expand. */
function hasNestedBrace(pattern: string): boolean {
  let depth = 0;
  for (const c of pattern) {
    if (c === '{') {
      depth++;
      if (depth > 1) return true;
    } else if (c === '}') {
      depth = Math.max(0, depth - 1);
    }
  }
  return false;
}

// A pattern with no "/" means "**/<pattern>", as models expect from Claude Code; one with "/"
// is used as written.
function widenBarePattern(pattern: string): string {
  return pattern.includes('/') ? pattern : `**/${pattern}`;
}

// Hidden (dot-leading) entries are skipped unless a pattern segment starting with "." names
// them: ".github/**" walks .github but not .git.
function hiddenAdmitters(pattern: string): Array<(name: string) => boolean> {
  const admitters: Array<(name: string) => boolean> = [];
  for (const segment of pattern.split('/')) {
    const namesHidden =
      segment.startsWith('.') ||
      (segment.startsWith('{') && segment.slice(1).split(',').some((alt) => alt.startsWith('.')));
    if (namesHidden) admitters.push(fileGlobMatcher(segment));
  }
  return admitters;
}

export const GlobTool = defineTool({
  name: 'Glob',
  description: 'Find files by glob pattern (e.g. "src/**/*.ts"). A pattern with no "/" searches every folder ("*.ts" means "**/*.ts"); a pattern containing "/" is matched as written. Hidden files and folders are skipped unless the pattern names them (e.g. ".github/**/*.yml", "**/.env*"). Returns paths sorted by modification time, newest first.',
  // For small local models.
  shortDescription: 'Find files matching a glob pattern, newest first.',
  // `path` is worded like Grep's: it means the same thing.
  inputSchema: z.object({
    pattern: z
      .string()
      .describe('Glob pattern to match file paths against, e.g. "src/**/*.ts" or "**/*.{ts,tsx}". A pattern with no "/" searches every folder ("*.ts" means "**/*.ts"); one containing "/" is matched as written. Supports *, **, ?, and non-nested {a,b,c} alternation.'),
    path: z.string().optional().describe('The directory to search in (relative to the working directory). Defaults to the current directory.'),
  }).strict(), // .strict(): an unknown parameter is an error the model can fix, never silently dropped
  // timeoutMs: a walk into a huge tree or network mount must end with an answer.
  caps: { maxChars: 30_000, timeoutMs: SEARCH_TIMEOUT_MS, fitsWindow: true },
  // Long paths can exceed maxChars with no `bounds` set. Same string as `bounds.moreHint` below.
  moreHint: 'narrow the glob pattern or pass a more specific path',
  permissionSubject: (a) => a.path ?? '.',
  async execute(args, ctx) {
    // Refuse nested braces honestly rather than answering "No files matched."
    if (hasNestedBrace(args.pattern)) {
      return {
        text: `Glob rejected: "${args.pattern}" uses a nested brace group (e.g. "{a,{b,c}}"), which this tool does not support. Use a single, non-nested {a,b,c} list instead.`,
        isError: true,
      };
    }
    if (args.pattern.length > MAX_GLOB_PATTERN) {
      return { text: `Glob rejected: the pattern is ${args.pattern.length} characters long and this tool reads up to ${MAX_GLOB_PATTERN}. Use a shorter pattern.`, isError: true };
    }
    // Paths are matched relative to the search folder, so a full path could only ever answer "No files matched".
    // Not re-rooted here: the permission check reads `path` alone.
    if (path.isAbsolute(args.pattern) || args.pattern.startsWith('~/')) {
      return { text: `Glob rejected: "${args.pattern}" is a full path. Put the folder in \`path\` and keep \`pattern\` relative to it (e.g. path "src", pattern "*.ts").`, isError: true };
    }
    const root = resolveP(args.path ?? '.', ctx.cwd);
    // A missing root must not read as "No files matched.". Name it, and suggest the Bash-cwd
    // path only if that exists. Other stat errors fall through to walk().
    try {
      if ((await fs.promises.stat(root)).isFile()) {
        return { text: `Glob failed: ${root} is a file, not a folder. Pass its folder as \`path\` and its name as the pattern, or Read it.`, isError: true };
      }
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        const hint = shellCwdMissHint(args.path ?? '.', ctx, (p) => {
          try {
            return fs.statSync(p).isDirectory();
          } catch {
            return false;
          }
        });
        return {
          text:
            `Glob failed: ${root} does not exist. Paths resolve from the workspace root (${ctx.cwd}); ` +
            `pass a path relative to it, or omit \`path\` to search the whole workspace.${hint}`,
          isError: true,
        };
      }
    }
    // Matcher and hidden-name list come from the SAME widened pattern.
    // A leading "./" means "from here": kept as written after it is dropped, never widened to every folder.
    const fromHere = args.pattern.replace(/^(?:\.\/)+/, '');
    const pattern = fromHere === args.pattern ? widenBarePattern(args.pattern) : fromHere;
    const matches = fileGlobMatcher(pattern);
    let pausedAt = cost.steps;
    const admitHidden = hiddenAdmitters(pattern);
    const found: Array<{ rel: string; file: string }> = [];
    let ceilingHit = false;
    // An interrupted walk must not hand back a partial list as complete.
    let interrupted = false;
    // Async so a big walk does not freeze the windows; sequential to keep hit order and the
    // ceiling exact.
    const walk = async (dir: string, rel: string): Promise<void> => {
      if (ctx.signal.aborted) { interrupted = true; return; }
      if (found.length >= WALK_CEILING) { ceilingHit = true; return; }
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        // Checked per entry: one directory can hold hundreds of thousands of matches.
        if (found.length >= WALK_CEILING) { ceilingHit = true; break; }
        if (ctx.signal.aborted) { interrupted = true; break; }
        // Hidden check comes before SKIP_DIRS. Yield periodically: star-heavy patterns are slow.
        if (cost.steps - pausedAt > 500_000) { await new Promise((resume) => setImmediate(resume)); pausedAt = cost.steps; }
        if (e.name.startsWith('.') && !admitHidden.some((admits) => admits(e.name))) continue;
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name);
          continue;
        }
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (matches(r)) found.push({ rel: r, file: path.join(dir, e.name) });
      }
    };
    await walk(root, '');
    // Written by index, so files with the same date keep walk order in the sort below.
    const dated: Array<{ rel: string; mtime: number } | undefined> = [];
    for (let at = 0; at < found.length && !interrupted; at += STAT_BATCH) {
      if (ctx.signal.aborted) { interrupted = true; break; }
      await Promise.all(found.slice(at, at + STAT_BATCH).map(async ({ rel, file }, i) => {
        try {
          dated[at + i] = { rel, mtime: (await fs.promises.stat(file)).mtimeMs };
        } catch {
          // benign: deleted between the walk and this lookup, so it is not a match
        }
      }));
    }
    if (interrupted) {
      return { text: 'Canceled: the user interrupted this search.', isError: true };
    }
    const hits = dated.filter((h) => h !== undefined);
    // Sort the whole walk BEFORE capping, so "newest first" is true of a capped list.
    hits.sort((a, b) => b.mtime - a.mtime);
    const shown = hits.slice(0, Math.round(RESULT_LIMIT * (ctx.outputScale ?? 1)));
    // Re-base onto the workspace root so Glob and Grep print the same paths.
    const base = path.relative(ctx.cwd, root);
    const rebase = (r: string) => {
      if (!base) return r; // search root IS the workspace root — already bare-relative.
      // Outside the workspace, return the absolute path (as Grep does), never one that reads as
      // a workspace file. toPosix to match Grep.
      if (base.startsWith('..') || path.isAbsolute(base)) return toPosix(path.join(root, r));
      // toPosix: path.relative uses '\' on Windows, walk() uses '/'.
      return `${toPosix(base)}/${r}`;
    };
    return {
      text: shown.length ? shown.map((h) => rebase(h.rel)).join('\n') : 'No files matched.',
      bounds: hits.length > shown.length
        ? {
            shown: shown.length,
            // A ceiling hit leaves the total unknown.
            total: ceilingHit ? null : hits.length,
            unit: 'files' as const,
            moreHint: 'narrow the glob pattern or pass a more specific path',
          }
        : undefined,
    };
  },
});
