// What Claude Code has enabled, as a fingerprint, plus the importer-output parser (slice 4: skills for Antigravity).
// Pure async fs, every root injected so tests hand it a temp home. Reads only Claude's own files
// (Claude's settings via claude-settings.ts, ~/.claude/plugins/installed_plugins.json, each plugin's manifest) — never anything under ~/.gemini.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readSettings } from '../claude-settings';

export interface EnabledPlugin {
  /** `name@marketplace`, as Claude Code writes it in enabledPlugins. */
  key: string;
  /** The part before the `@`; what agy names the plugin in its own manifest. */
  name: string;
  installPath: string | null;
  version: string;
  /** True when the plugin carries `.claude-plugin/plugin.json` (the only layout `agy plugin import claude` can see). */
  standardLayout: boolean;
  /** True when the plugin has a root `plugin.json` (the layout that needs staging). A plugin with neither manifest cannot be imported at all. */
  rootManifest: boolean;
  /** The name inside plugin.json, which may differ from the key's. */
  manifestName: string | null;
}

async function readJson(file: string): Promise<Record<string, any> | null> {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')); }
  catch { return null; /* benign: a missing or torn file is "nothing enabled / unknown", decided by the caller */ }
}

async function mtime(p: string): Promise<number> {
  try { return Math.round((await fs.promises.stat(p)).mtimeMs); } catch { return 0; /* benign: absent = 0 in the fingerprint */ }
}

/**
 * The enabled plugins, or null when Claude's settings carry no `enabledPlugins` at all (callers must then remove NOTHING).
 * WHY through claude-settings.ts: it is the one reader of that file (guard claude-settings.test.ts). It answers `{}` for a
 * missing or torn file, which reads here as "no enabledPlugins" and so as unknown, never as "everything was disabled".
 * Claude Code keeps the key (as {}) even when the last plugin is disabled, so a real "nothing enabled" is still `{}`.
 */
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

/**
 * mtime + size of every file under a plugin's skills/, commands/ and hooks/ (any depth) plus its .mcp.json, one token each.
 * WHY recursive: a skill's references and scripts live below skills/<name>/, and a folder's own time moves only when a direct
 * child is added or removed, so editing a nested file went unseen. WHY size as well: a coarse clock can give an edit the old time.
 * Bounded (entries and depth), async, sorted (the order must not depend on the disk), and it never follows a link out of the tree.
 */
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

/**
 * Fingerprint of "which skills Antigravity should have": key + version + timestamps per enabled plugin.
 * WHY every file under skills/, commands/ and hooks/ plus .mcp.json is stat'ed (contentTimes): a folder's own mtime moves only when a
 * direct child is added or removed, so editing a file would otherwise go unseen. A plugin upgrade swaps the whole folder (new mtimes anyway).
 */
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

/**
 * Parse `agy plugin import` output: `[ok] name`, `[skip] name (already imported...)`, and `⚠ ...` lines that belong to the
 * plugin printed above them. WHY tolerant: the format is agy's, not ours — an unknown line is ignored, never an error.
 */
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

/** Claude Code tool names with no agy counterpart (Task, TodoWrite, AskUserQuestion measured against agy 1.5.30: copied unchanged, nothing reported). Matched in allowed-tools, or in the body only as a tool: `Name` in backticks or "Name tool". */
const CLAUDE_ONLY_TOOLS = ['Task', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode', 'SlashCommand'];

/** The Claude-only tool names a skill or command file uses. */
export function claudeOnlyToolsIn(markdown: string): string[] {
  const found = new Set<string>();
  const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  const front = fm?.[1] ?? '';
  // WHY the body starts after the closing delimiter: slicing by the front text's length left the `---` lines (and part of the front) in the body.
  const body = fm ? markdown.slice(fm[0].length) : markdown;
  const allowed = /^allowed-tools:\s*(.*(?:\r?\n[ \t]+.*|\r?\n-\s.*)*)/m.exec(front)?.[1] ?? '';
  for (const tool of CLAUDE_ONLY_TOOLS) {
    if (new RegExp(`(^|[^A-Za-z])${tool}([^A-Za-z]|$)`).test(allowed)) found.add(tool);
    // WHY tool context only: "TodoWrite" or "Task" in ordinary prose (a name, a sentence) is not a tool call the skill depends on.
    if (new RegExp(`\`${tool}\``).test(body) || new RegExp(`\\b${tool} tool\\b`).test(body)) found.add(tool);
  }
  return [...found];
}
