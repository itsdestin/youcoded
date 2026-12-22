// "What the assistant was given" for an Antigravity chat. State only what is known, from three sources: what agy told us over ACP
// (AgyLive), `agy plugin list --json`, and the files agy documents reading (`scanAgyDisk`, runs in the session-discovery worker).
// Never agy's system prompt, tools or memory (Terms) or credentials: the scan opens only named paths. agy's 24,000-byte cut of rules
// files is not shown: the panel's "shortened" wording would blame the wrong thing.
import fs from 'node:fs';
const fsp = fs.promises;
import path from 'node:path';
import type { SessionContext, SessionContextSkill } from '../../shared/types';
import type { AcpCommand } from './acp-types';

/** Every location the scan reads, against agy 1.6.1's bundled docs and antigravity.google/docs (pinned by agy-context.test.ts: agy
 *  updates weekly, so changes are deliberate). `~/.gemini/GEMINI.md` is listed by agy's `/context` page only. Not read, being
 *  undocumented or in one doc version only: `~/.gemini/AGENTS.md`, `~/.gemini/config/{AGENTS,GEMINI}.md` and `rules/`,
 *  `.agents/rules.json`. */
export const AGY_LOOKUP = {
  checkedAgainst: '1.6.1',
  ruleNames: ['GEMINI.md', 'AGENTS.md'],
  /** A customization root holds rules/, skills/ and hooks.json. */
  customizationDirs: ['.agents', '.agent', '_agents', '_agent'],
  /** The walk up stops here (a non-colocated jj repo has only `.jj`). */
  repoMarkers: ['.git', '.jj'],
  globalRules: [['.gemini', 'GEMINI.md']],
  skillsJson: 'skills.json',
  globalSkillsJson: ['.gemini', 'config', 'skills.json'],
  globalSkillDirs: [['.gemini', 'config', 'skills'], ['.agents', 'skills'], ['.gemini', 'antigravity-cli', 'skills'], ['.gemini', 'skills']],
  mcpConfig: ['.gemini', 'config', 'mcp_config.json'],
  globalHooks: ['.gemini', 'config', 'hooks.json'],
  hookEvents: ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop'],
} as const;

/** One plugin as `agy plugin list --json` prints it (1.6.1). */
export interface AgyPluginInfo { name: string; enabled: boolean; path: string; skills: string[]; rules: string[]; mcpServers: string[]; hooks: string[] }

interface AgyDiskSkill { name: string; description?: string; scope: 'global' | 'project'; file: string }
interface AgyHookFile { path: string; scope: 'global' | 'project'; hooks: Array<{ name: string; enabled: boolean; events: string[] }> }
/** Paths stay in main: the record carries only what the panel shows. */
export interface AgyDisk {
  /** Repository top first. */
  projectFiles: string[];
  globalFiles: Array<{ path: string; plugin?: string }>;
  skills: AgyDiskSkill[];
  mcpServers: Array<{ name: string; enabled: boolean }>;
  hookFiles: AgyHookFile[];
}

/** What agy itself reported for this chat. Every field is agy's own word; absent = not reported (yet). */
export interface AgyLive {
  model?: string; effort?: string; mode?: string; window?: number; plan?: string; version?: string;
  commands?: AcpCommand[];
}

// Async although in a worker: src/main's blocking-call list may only shrink.
const isFile = async (p: string): Promise<boolean> => { try { return (await fsp.stat(p)).isFile(); } catch { return false; /* benign: absent */ } };
const isPresent = async (p: string): Promise<boolean> => { try { await fsp.lstat(p); return true; } catch { return false; /* benign: absent */ } };
const listDir = async (p: string): Promise<string[]> => { try { return (await fsp.readdir(p)).sort(); } catch { return []; /* benign: no such folder */ } };
const readJson = async (p: string): Promise<unknown> => { try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; /* benign: absent or torn = nothing set */ } };
const filterAsync = async <T>(items: T[], keep: (x: T) => Promise<boolean>): Promise<T[]> => {
  const out: T[] = [];
  for (const x of items) if (await keep(x)) out.push(x);
  return out;
};

/** The first few KB, enough for front matter. */
async function head(file: string, bytes = 8192): Promise<string> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; /* benign: unreadable = no front matter */ } finally { if (fh) await fh.close().catch(() => { /* benign */ }); }
}

/** One plain YAML scalar from front matter, unquoted. */
function frontField(text: string, field: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const raw = fm ? new RegExp(`^${field}:[ \\t]*(.+)$`, 'm').exec(fm)?.[1]?.trim() : undefined;
  return raw ? raw.replace(/^(['"])(.*)\1$/, '$2') : undefined;
}

/** The chat folder and parents up to the repository top. Outside a repository only the chat folder: agy documents no other walk. */
async function walkUp(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  let dir = path.resolve(cwd);
  while (true) {
    dirs.push(dir);
    for (const m of AGY_LOOKUP.repoMarkers) if (await isPresent(path.join(dir, m))) return dirs;
    const parent = path.dirname(dir);
    if (parent === dir) return [path.resolve(cwd)];
    dir = parent;
  }
}

/** By real paths; false when either cannot be resolved. */
async function insideRealFolder(file: string, folder: string): Promise<boolean> {
  try {
    const [rf, rd] = await Promise.all([fsp.realpath(file), fsp.realpath(folder)]);
    return rf.startsWith(rd + path.sep);
  } catch { return false; /* benign: unresolvable = not provably inside, so not listed */ }
}

async function realOr(p: string): Promise<string> { try { return await fsp.realpath(p); } catch { return p; /* benign: compared by its own name */ } }

/** Only `always_on`: other triggers load later or never, and a file without `trigger:` is discarded. */
async function alwaysOnRules(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const c of AGY_LOOKUP.customizationDirs) {
    const rulesDir = path.join(dir, c, 'rules');
    for (const name of await listDir(rulesDir)) {
      const file = path.join(rulesDir, name);
      if (name.endsWith('.md') && await isFile(file) && frontField(await head(file), 'trigger') === 'always_on') out.push(file);
    }
  }
  return out;
}

async function hookFile(file: string, scope: 'global' | 'project'): Promise<AgyHookFile | null> {
  const raw = await readJson(file);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hooks = Object.entries(raw as Record<string, unknown>).flatMap(([name, spec]) => {
    if (!spec || typeof spec !== 'object') return [];
    const s = spec as Record<string, unknown>;
    return [{ name, enabled: s.enabled !== false, events: AGY_LOOKUP.hookEvents.filter((e) => Array.isArray(s[e])) as string[] }];
  });
  return { path: file, scope, hooks };
}

/** One `entries` item of a skills.json, ready to scan: the folder (scanned one level deep) and which of its items load. */
interface SkillsEntry { dir: string; keep: (folder: string, full: string) => boolean }

/** json_configs.md matching: no `/` = exact folder name; with `/` = raw suffix of the folder path. `/` becomes `sep` for Windows
 *  (a parameter so tests can check it anywhere). */
export function skillsItemMatches(value: string, folder: string, full: string, sep: string = path.sep): boolean {
  return value.includes('/') ? full.endsWith(value.split('/').join(sep)) : folder === value;
}
/** `include_only`: an item name or a subpath under the entry, matched on a segment boundary. */
export function skillsEntryIncludes(value: string, folder: string, full: string, sep: string = path.sep): boolean {
  return value === folder || full.endsWith(sep + value.split('/').join(sep));
}
const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);

/** Folders a skills.json declares. `~/` is home; relative is from `base`, else the repository top. `inherits` go four deep, no cycles.
 *  A torn file adds nothing. */
async function skillsJsonEntries(file: string, where: { home: string; base: string | null; repoTop: string | null }, depth = 0, visited = new Set<string>()): Promise<SkillsEntry[]> {
  if (depth > 4 || visited.has(file)) return [];
  visited.add(file);
  const raw = await readJson(file);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const cfg = raw as { entries?: unknown; inherits?: unknown };
  const resolve = async (p: string): Promise<string | null> => {
    if (path.isAbsolute(p)) return p;
    if (p.startsWith('~/')) return path.join(where.home, p.slice(2));
    if (!where.base) return null;
    const near = path.resolve(where.base, p);
    if (await isPresent(near) || !where.repoTop) return near;
    return path.resolve(where.repoTop, p);
  };
  const out: SkillsEntry[] = [];
  for (const e of Array.isArray(cfg.entries) ? cfg.entries : []) {
    if (!e || typeof e !== 'object' || typeof (e as { path?: unknown }).path !== 'string') continue;
    const dir = await resolve((e as { path: string }).path);
    if (!dir) continue;
    // include_only values starting with `/` or holding `..` are ignored.
    const only = stringList((e as { include_only?: unknown }).include_only).filter((v) => !v.startsWith('/') && !v.includes('..'));
    const exclude = stringList((e as { exclude?: unknown }).exclude);
    out.push({ dir, keep: (folder, full) => (only.length === 0 || only.some((v) => skillsEntryIncludes(v, folder, full))) && !exclude.some((v) => skillsItemMatches(v, folder, full)) });
  }
  for (const inh of Array.isArray(cfg.inherits) ? cfg.inherits : []) {
    if (!inh || typeof inh !== 'object' || typeof (inh as { path?: unknown }).path !== 'string') continue;
    const target = await resolve((inh as { path: string }).path);
    if (!target) continue;
    const only = stringList((inh as { include_only?: unknown }).include_only);
    const exclude = stringList((inh as { exclude?: unknown }).exclude);
    for (const entry of await skillsJsonEntries(target, { ...where, base: path.dirname(target) }, depth + 1, visited)) {
      out.push({ dir: entry.dir, keep: (folder, full) => entry.keep(folder, full) && (only.length === 0 || only.some((v) => skillsItemMatches(v, folder, full))) && !exclude.some((v) => skillsItemMatches(v, folder, full)) });
    }
  }
  return out;
}

/** Runs in the session-discovery worker. Never throws for an unreadable file. Only enabled plugins count. */
export async function scanAgyDisk(cwd: string, home: string, plugins: AgyPluginInfo[]): Promise<AgyDisk> {
  const dirs = await walkUp(cwd);
  const seen = new Set<string>();
  const once = async (p: string) => { const r = await realOr(p); if (seen.has(r)) return false; seen.add(r); return true; };

  // Collected narrow to broad, then reversed.
  const perDir: string[][] = [];
  for (const dir of dirs) perDir.push([...await filterAsync(AGY_LOOKUP.ruleNames.map((n) => path.join(dir, n)), isFile), ...await alwaysOnRules(dir)]);
  const projectFiles = await filterAsync(perDir.reverse().flat(), once);

  const on = plugins.filter((p) => p.enabled);
  const globalFiles: AgyDisk['globalFiles'] = [
    ...(await filterAsync(AGY_LOOKUP.globalRules.map((parts) => path.join(home, ...parts)), async (p) => await isFile(p) && await once(p))).map((p) => ({ path: p })),
    ...await filterAsync(on.flatMap((p) => p.rules.map((r) => ({ path: path.join(p.path, 'rules', r), plugin: p.name }))), async (f) => await isFile(f.path) && await once(f.path)),
  ];

  // agy's precedence: the walk's folders, its skills.json, global folders and plugins, global skills.json. First name wins.
  const skills: AgyDiskSkill[] = [];
  const names = new Set<string>();
  // agy names a skill by its frontmatter `name`, which need not match the folder.
  const addOne = async (file: string, folder: string, scope: 'global' | 'project', wanted?: ReadonlySet<string>, root?: string) => {
    if (!await isFile(file)) return;
    // Security: a skills.json folder can be anywhere and its text is readable from the panel (phones too), so a SKILL.md whose real
    // path leaves the declaring folder is not listed.
    if (root && !await insideRealFolder(file, root)) return;
    const text = await head(file);
    const name = frontField(text, 'name') ?? folder;
    // The plugin list may give a skill's name or its folder.
    if (wanted && !wanted.has(name) && !wanted.has(folder)) return;
    if (names.has(name)) return;
    names.add(name);
    const description = frontField(text, 'description');
    skills.push({ name, scope, file, ...(description ? { description } : {}) });
  };
  const addDir = async (dir: string, scope: 'global' | 'project', keep: (folder: string, full: string) => boolean = () => true, wanted?: ReadonlySet<string>, declared = false) => {
    for (const folder of await listDir(dir)) {
      const full = path.join(dir, folder);
      if (keep(folder, full)) await addOne(path.join(full, 'SKILL.md'), folder, scope, wanted, declared ? dir : undefined);
    }
  };
  const repoTop = dirs[dirs.length - 1];
  for (const dir of dirs) for (const c of AGY_LOOKUP.customizationDirs) await addDir(path.join(dir, c, 'skills'), 'project');
  for (const dir of dirs) {
    for (const entry of await skillsJsonEntries(path.join(dir, '.agents', AGY_LOOKUP.skillsJson), { home, base: dir, repoTop })) {
      await addDir(entry.dir, 'project', entry.keep, undefined, true);
    }
  }
  for (const parts of AGY_LOOKUP.globalSkillDirs) await addDir(path.join(home, ...parts), 'global');
  for (const p of on) await addDir(path.join(p.path, 'skills'), 'global', undefined, new Set(p.skills));
  // No base for the global file: "relative to the repository root" means nothing there, so only absolute and `~/` entries load.
  for (const entry of await skillsJsonEntries(path.join(home, ...AGY_LOOKUP.globalSkillsJson), { home, base: null, repoTop: null })) {
    await addDir(entry.dir, 'global', entry.keep, undefined, true);
  }

  const mcp = await readJson(path.join(home, ...AGY_LOOKUP.mcpConfig)) as { mcpServers?: Record<string, { disabled?: unknown }> } | null;
  const mcpServers = mcp?.mcpServers && typeof mcp.mcpServers === 'object' && !Array.isArray(mcp.mcpServers)
    ? Object.entries(mcp.mcpServers).map(([name, s]) => ({ name, enabled: !(s && s.disabled === true) }))
    : [];

  const hookPaths: [string, 'global' | 'project'][] = [
    [path.join(home, ...AGY_LOOKUP.globalHooks), 'global'],
    ...[...dirs].reverse().flatMap((dir) => AGY_LOOKUP.customizationDirs.map((c): [string, 'project'] => [path.join(dir, c, 'hooks.json'), 'project'])),
  ];
  const hookFiles: AgyHookFile[] = [];
  for (const [file, scope] of hookPaths) { const h = await hookFile(file, scope); if (h) hookFiles.push(h); }

  return { projectFiles, globalFiles, skills, mcpServers, hookFiles };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Null when the output is not 1.6.1's list; entries without name or path are dropped. */
export function parseAgyPluginList(stdout: string): AgyPluginInfo[] | null {
  let raw: unknown;
  try { raw = JSON.parse(stdout); } catch { return null; /* benign: not JSON = not the list */ }
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((p): AgyPluginInfo[] => {
    if (!p || typeof p !== 'object' || typeof p.name !== 'string' || typeof p.path !== 'string') return [];
    return [{ name: p.name, enabled: p.enabled !== false, path: p.path, skills: strings(p.skills), rules: strings(p.rules), mcpServers: strings(p.mcpServers), hooks: strings(p.hooks) }];
  });
}

/** The panel's record. `plugins` null = unknown (omit the group, never say "none"). Once agy lists its commands only the skills it
 *  OFFERS are shown; until then the disk scan stands in. */
export function buildAgyContext(disk: AgyDisk, plugins: AgyPluginInfo[] | null, live: AgyLive, appServers: string[]): SessionContext {
  const offered = live.commands ? new Set(live.commands.map((c) => c.name)) : null;
  const onDisk = new Set(disk.skills.map((s) => s.name));
  const skills: SessionContextSkill[] = disk.skills
    .filter((s) => !offered || offered.has(s.name))
    .map((s) => ({ id: s.name, label: s.name, ...(s.description ? { description: s.description } : {}), scope: s.scope }));
  const nearest = disk.projectFiles[disk.projectFiles.length - 1];
  const facts = { effort: live.effort, mode: live.mode, plan: live.plan, version: live.version };
  return {
    assembledBy: 'antigravity',
    modelLabel: live.model ?? null,
    contextWindowTokens: live.window ?? null,
    // Never sent over ACP.
    systemPrompt: null,
    systemPromptSections: null,
    projectInstructions: nearest ? { path: nearest, truncated: false, note: null } : null,
    projectInstructionFiles: disk.projectFiles.map((p) => ({ path: p, truncated: false })),
    userInstructions: null,
    globalInstructionFiles: disk.globalFiles.map((f) => ({ path: f.path, truncated: false, ...(f.plugin ? { plugin: f.plugin } : {}) })),
    skills,
    // agy lists its skills to the model itself.
    skillsOffered: true,
    ...(live.commands ? { offeredCommands: live.commands.filter((c) => !onDisk.has(c.name)).map((c) => ({ name: c.name, ...(c.description ? { description: c.description } : {}) })) } : {}),
    // agy's tools are known only to agy.
    tools: null,
    droppedMcpServers: [],
    toolServers: [
      ...appServers.map((name) => ({ name, source: 'youcoded' as const, enabled: true })),
      ...disk.mcpServers.map((s) => ({ name: s.name, source: 'settings' as const, enabled: s.enabled })),
      ...(plugins ?? []).filter((p) => p.enabled).flatMap((p) => p.mcpServers.map((name) => ({ name, source: 'plugin' as const, plugin: p.name, enabled: true }))),
    ],
    ...(plugins ? { plugins: plugins.map(({ name, enabled, skills: s, rules, mcpServers, hooks }) => ({ name, enabled, skills: s, rules, mcpServers, hooks })) } : {}),
    hookFiles: disk.hookFiles.map((h) => ({ path: h.path, scope: h.scope, hooks: h.hooks })),
    engineFacts: Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined)) as NonNullable<SessionContext['engineFacts']>,
  };
}

/** The file behind a panel row. Security: a row's text may be read from a phone, so the path comes only from the scan, never the request. */
export function agyContextFile(disk: AgyDisk, kind: 'project' | 'user' | 'skill', id: string | undefined): string | null {
  if (typeof id !== 'string') return null;
  if (kind === 'project') return disk.projectFiles.includes(id) ? id : null;
  if (kind === 'user') return disk.globalFiles.some((f) => f.path === id) ? id : null;
  if (kind === 'skill') return disk.skills.find((s) => s.name === id)?.file ?? null;
  return null;
}
