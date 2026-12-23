// What Claude Code has enabled, as a fingerprint, plus the importer-output parser. Reads only Claude's own files, never ~/.gemini.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readSettings } from '../claude-settings';

export interface EnabledPlugin {
  /** `name@marketplace`. */
  key: string;
  /** Also what agy names the plugin. */
  name: string;
  installPath: string | null;
  version: string;
  /** Has `.claude-plugin/plugin.json`, the only layout `agy plugin import claude` sees. */
  standardLayout: boolean;
  /** Root `plugin.json` only: needs staging. Neither manifest = cannot be imported. */
  rootManifest: boolean;
  /** May differ from the key's. */
  manifestName: string | null;
}

async function readJson(file: string): Promise<Record<string, any> | null> {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')); }
  catch { return null; /* benign: a missing or torn file is "nothing enabled / unknown", decided by the caller */ }
}

async function mtime(p: string): Promise<number> {
  try { return Math.round((await fs.promises.stat(p)).mtimeMs); } catch { return 0; /* benign: absent = 0 in the fingerprint */ }
}

/** Null when settings carry no `enabledPlugins` (or are unreadable): callers must remove NOTHING. "Nothing enabled" is `{}`.
 *  Read through claude-settings.ts, the one reader of that file. */
export async function readEnabledPlugins(claudeDir: string): Promise<EnabledPlugin[] | null> {
  const settings = await readSettings();
  if (!settings.enabledPlugins || typeof settings.enabledPlugins !== 'object') return null;
  const enabled = settings.enabledPlugins as Record<string, unknown>;
  const installed = (await readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json')))?.plugins ?? {};
  const out: EnabledPlugin[] = [];
  for (const key of Object.keys(enabled).filter((k) => enabled[k] === true).sort()) {
    const entry = Array.isArray(installed[key]) ? installed[key][0] : null;
    const installPath = typeof entry?.installPath === 'string' ? entry.installPath : null;
    const dot = installPath ? await readJson(path.join(installPath, '.claude-plugin', 'plugin.json')) : null;
    const root = installPath && !dot ? await readJson(path.join(installPath, 'plugin.json')) : null;
    const manifest = dot ?? root;
    out.push({
      key, name: key.split('@')[0]!, installPath, standardLayout: !!dot, rootManifest: !!root,
      version: String(manifest?.version ?? entry?.version ?? ''),
      manifestName: typeof manifest?.name === 'string' ? manifest.name : null,
    });
  }
  return out;
}

const WALK_MAX_ENTRIES = 3000;
const WALK_MAX_DEPTH = 6;

/** mtime+size of every file under skills/, commands/, hooks/ and .mcp.json: a folder's mtime misses nested edits, and coarse
 *  clocks miss some. Bounded, sorted, never follows links. */
async function contentTimes(dir: string): Promise<string[]> {
  const tokens: string[] = [];
  let budget = WALK_MAX_ENTRIES;
  const stat = async (p: string) => { try { const st = await fs.promises.lstat(p); return `${Math.round(st.mtimeMs)}:${st.size}`; } catch { return '0'; /* benign: absent */ } };
  const walk = async (d: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; /* benign: no such folder */ }
    entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    for (const e of entries) {
      if (budget-- <= 0) { tokens.push('truncated'); return; }
      const full = path.join(d, e.name);
      tokens.push(`${path.relative(dir, full)}=${await stat(full)}`);
      if (e.isDirectory() && depth < WALK_MAX_DEPTH) await walk(full, depth + 1);
    }
  };
  for (const sub of ['skills', 'commands', 'hooks']) await walk(path.join(dir, sub), 1);
  tokens.push(`.mcp.json=${await stat(path.join(dir, '.mcp.json'))}`);
  return tokens;
}

/** Fingerprint of which skills agy should have. */
export async function computeSkillsHash(plugins: EnabledPlugin[]): Promise<string> {
  const lines: string[] = [];
  for (const p of plugins) {
    const dir = p.installPath;
    const times = dir ? [...await Promise.all([dir, path.join(dir, 'plugin.json'), path.join(dir, '.claude-plugin', 'plugin.json')].map(mtime)), ...await contentTimes(dir)] : [];
    lines.push([p.key, p.version, dir ?? '', ...times].join('|'));
  }
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32);
}

export interface ImportLine { name: string; status: 'ok' | 'skip' | 'other'; warnings: string[] }

/** `[ok]`, `[skip]` and `⚠` lines. The format is agy's, so unknown lines are ignored. */
export function parseImportOutput(text: string): ImportLine[] {
  const lines: ImportLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const head = /^\s*\[(\w+)\]\s+(\S+)/.exec(raw);
    if (head) { lines.push({ name: head[2]!, status: head[1] === 'ok' ? 'ok' : head[1] === 'skip' ? 'skip' : 'other', warnings: [] }); continue; }
    const warn = /^\s*⚠\s*(.+?)\s*$/.exec(raw);
    if (warn && lines.length > 0) lines[lines.length - 1]!.warnings.push(warn[1]!);
  }
  return lines;
}

/** Tools agy has no counterpart for. */
const CLAUDE_ONLY_TOOLS = ['Task', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode', 'SlashCommand'];

export function claudeOnlyToolsIn(markdown: string): string[] {
  const found = new Set<string>();
  const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  const front = fm?.[1] ?? '';
  // Slice after the closing delimiter, not by the front text's length.
  const body = fm ? markdown.slice(fm[0].length) : markdown;
  const allowed = /^allowed-tools:\s*(.*(?:\r?\n[ \t]+.*|\r?\n-\s.*)*)/m.exec(front)?.[1] ?? '';
  for (const tool of CLAUDE_ONLY_TOOLS) {
    if (new RegExp(`(^|[^A-Za-z])${tool}([^A-Za-z]|$)`).test(allowed)) found.add(tool);
    // Only tool-like mentions: "Task" in prose is not a dependency.
    if (new RegExp(`\`${tool}\``).test(body) || new RegExp(`\\b${tool} tool\\b`).test(body)) found.add(tool);
  }
  return [...found];
}
