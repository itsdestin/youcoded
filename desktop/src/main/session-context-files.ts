// The commands, rules-folder files and helpers a Claude Code chat reads from `.claude` folders, for the
// "What the assistant was given" pop-up (card #255). YouCoded's own engine reports what it loaded itself.
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { SessionContext, SessionContextFile } from '../shared/types';
import { parseFrontmatter } from './harness/specialists/frontmatter';
import { parseRulePaths } from './project-context';

type Scope = SessionContextFile['scope'];
type Found = { file: string; rel: string };

// Sub-folders count (Claude Code reads them); the depth bound stops a link loop.
async function markdownFiles(dir: string, rel = '', depth = 0): Promise<Found[]> {
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch { return []; } // no such folder (the usual case), or one we cannot list: nothing to name
  const out: Found[] = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, e.name);
    if (e.isDirectory() && depth < 3) out.push(...await markdownFiles(file, `${rel}${e.name}/`, depth + 1));
    // A link is followed for a file only.
    else if (!e.isDirectory() && e.name.endsWith('.md')) out.push({ file, rel: `${rel}${e.name}` });
  }
  return out;
}

async function head(file: string): Promise<{ name?: string; description?: string; paths: string[] }> {
  try {
    if (!(await fs.promises.stat(file)).isFile()) return { paths: [] };
    const raw = (await fs.promises.readFile(file, 'utf8')).slice(0, 4000);
    const parsed = parseFrontmatter(raw);
    const data = 'data' in parsed ? parsed.data : {};
    const text = (v: unknown) => (typeof v === 'string' && v ? v.replace(/^["']|["']$/g, '') : undefined);
    const fm = /^---\s*([\s\S]*?)\s*---/.exec(raw)?.[1] ?? '';
    return { name: text(data.name), description: text(data.description), paths: parseRulePaths(fm) };
  } catch {
    return { paths: [] }; // unreadable: still named, with nothing read out of it
  }
}

/** The project's folders, git root first, as far as rules are read. */
async function rootsDownTo(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    dirs.unshift(dir);
    if (await fs.promises.access(path.join(dir, '.git')).then(() => true, () => false)) return dirs;
    if (path.dirname(dir) === dir) return [path.resolve(cwd)];
  }
}

const real = (p: string) => fs.promises.realpath(p).catch(() => path.resolve(p));

export async function collectClaudeContextFiles(
  cwd: string, skillNames: ReadonlySet<string>,
): Promise<Pick<SessionContext, 'commandFiles' | 'ruleFiles' | 'helperFiles'>> {
  const global = path.join(os.homedir(), '.claude');
  const globalReal = await real(global);
  // A chat started in the home folder must not list every file twice.
  const own = async (dirs: string[]) => {
    const out: string[] = [];
    for (const d of dirs) { const c = path.join(d, '.claude'); if (await real(c) !== globalReal) out.push(c); }
    return out;
  };
  const here = await own([cwd]);
  const chain = await own(await rootsDownTo(cwd));
  const scan = async (roots: string[], sub: string) => (await Promise.all(roots.map((r) => markdownFiles(path.join(r, sub))))).flat();

  // One name runs one file: a skill over a command, your own command over the project's,
  // the project's helper over your own (Claude Code's order).
  const named = async (first: [Scope, string[]], second: [Scope, string[]], sub: string, skip: ReadonlySet<string>) => {
    const seen = new Set(skip);
    const out: SessionContextFile[] = [];
    for (const [scope, roots] of [first, second]) {
      for (const f of await scan(roots, sub)) {
        const info = await head(f.file);
        const name = (sub === 'agents' && info.name) || path.basename(f.file, '.md');
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ name, path: f.file, scope, ...(info.description ? { description: info.description } : {}) });
      }
    }
    return out;
  };
  const commandFiles = await named(['global', [global]], ['project', here], 'commands', skillNames);
  const helperFiles = await named(['project', here], ['global', [global]], 'agents', new Set());

  const ruleFiles: SessionContextFile[] = [];
  for (const [scope, roots] of [['global', [global]], ['project', chain]] as Array<[Scope, string[]]>) {
    for (const f of await scan(roots, 'rules')) {
      const { paths } = await head(f.file);
      const everyFile = paths.length === 0 || (paths.length === 1 && paths[0] === '**');
      ruleFiles.push({
        name: f.rel, path: f.file, scope,
        ...(everyFile ? {} : { when: paths.length === 1 ? paths[0] : `${paths[0]} +${paths.length - 1} more` }),
      });
    }
  }

  return {
    ...(commandFiles.length ? { commandFiles } : {}),
    ...(ruleFiles.length ? { ruleFiles } : {}),
    ...(helperFiles.length ? { helperFiles } : {}),
  };
}
