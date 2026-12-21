// What an ANTIGRAVITY chat was given — the third engine of the "What the assistant was given" panel (claude-code-context.ts is the
// second; NativeSessionHost.buildSessionContext the first).
//
// The same rule as the Claude Code record: say what we actually know, mark the rest as Antigravity's own, never present a guess as a
// fact. Three sources, kept apart because they are trusted differently:
//
//  · What agy TOLD us over ACP (exact): the model family, effort and mode (configOptions), the context window (usage_update.size),
//    the plan name (session/new _meta.antigravity.tier), its version (initialize agentInfo), and the commands and skills it offers
//    (available_commands_update). The manager collects these as `AgyLive`.
//  · What agy LISTS through a documented command (exact): `agy plugin list --json` — plugins, on or off, and what each brings.
//  · What we READ from the same files agy's documentation says it reads (accurate, not exact): GEMINI.md / AGENTS.md from the chat
//    folder up to the repository top, `.agents/rules/*.md` that are always on, `~/.gemini/GEMINI.md`, the skills folders and the
//    `skills.json` files that declare more, the global tool servers and the hooks files of every customization root. `scanAgyDisk`
//    below; it runs in the session-discovery worker (performance rule 1).
//
// What is NOT here and never will be: agy's system prompt, its built-in tool list and its memory (all Google's own; reading them would
// mean opening agy's private store, which the Terms forbid). Credentials are never touched: the scan opens only the named paths below.
// Not shown although computable: agy cuts each rules file at 24,000 bytes. The panel's only "shortened" wording blames the model's
// window, which would name the wrong cause, and agy's `@[label](path)` includes change the size, so the cut is left out.
import fs from 'node:fs';
const fsp = fs.promises;
import path from 'node:path';
import type { SessionContext, SessionContextSkill } from '../../shared/types';
import type { AcpCommand } from './acp-types';

/**
 * Every location the scan reads, in one table, with the agy version it was checked against (bundled `agy-customizations` docs of
 * 1.6.1, which win where they speak, plus https://antigravity.google/docs/skills.md and https://antigravity.google/docs/cli/commands/context, 2026-12-21). WHY one pinned
 * table: agy updates itself weekly and the doc pages already disagree between versions; a change here must be deliberate (pinned by
 * agy-context.test.ts).
 *  - globalRules: the bundled rules.md names NO every-project file. `~/.gemini/GEMINI.md` is kept because agy's own `/context` page
 *    lists it among the files it loads. Left out: `~/.gemini/AGENTS.md` and `~/.gemini/config/{AGENTS,GEMINI}.md` (one web page
 *    version each), `~/.gemini/config/rules/` and `~/.gemini/antigravity-cli/rules/` (not in the bundled docs).
 *  - `.agents/rules.json`: the bundled SKILL.md names it but documents no format, so it is not read.
 *  - skills.json: documented (json_configs.md) in every `.agents/` folder of the walk and at `~/.gemini/config/skills.json`.
 *  - hooks.json: in each customization root (hooks.md), and the bundled SKILL.md finds those roots by the same walk as the rules,
 *    with `~/.gemini/config/` as the global one.
 */
export const AGY_LOOKUP = {
  checkedAgainst: '1.6.1',
  ruleNames: ['GEMINI.md', 'AGENTS.md'],
  /** A customization root: the folder that holds rules/, skills/ and hooks.json. agy accepts all four spellings. */
  customizationDirs: ['.agents', '.agent', '_agents', '_agent'],
  /** The repository top, where the walk up stops (a non-colocated jj repo has only `.jj`). */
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
/** What the scan found on disk. Paths stay in main: the record carries only what the panel shows. */
export interface AgyDisk {
  /** Broad to narrow (the repository top first, the chat folder last) — the order the panel lists a chain in. */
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

// WHY all asynchronous although the scan runs in the discovery worker: this file sits under src/main, whose blocking-call list may only
// shrink (performance rule 1), and an async scan costs the worker nothing.
const isFile = async (p: string): Promise<boolean> => { try { return (await fsp.stat(p)).isFile(); } catch { return false; /* benign: absent */ } };
const isPresent = async (p: string): Promise<boolean> => { try { await fsp.lstat(p); return true; } catch { return false; /* benign: absent */ } };
const listDir = async (p: string): Promise<string[]> => { try { return (await fsp.readdir(p)).sort(); } catch { return []; /* benign: no such folder */ } };
const readJson = async (p: string): Promise<unknown> => { try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; /* benign: absent or torn = nothing set */ } };
const filterAsync = async <T>(items: T[], keep: (x: T) => Promise<boolean>): Promise<T[]> => {
  const out: T[] = [];
  for (const x of items) if (await keep(x)) out.push(x);
  return out;
};

/** The first few KB of a file: enough for its front matter. WHY not the whole file: a rules file or SKILL.md may be large, and only the
 *  header is needed here (the panel reads a body when its row is opened). */
async function head(file: string, bytes = 8192): Promise<string> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; /* benign: unreadable = no front matter */ } finally { if (fh) await fh.close().catch(() => { /* benign */ }); }
}

/** One front-matter field, unquoted. Plain YAML scalars only, which is what agy's docs show for these fields. */
function frontField(text: string, field: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const raw = fm ? new RegExp(`^${field}:[ \\t]*(.+)$`, 'm').exec(fm)?.[1]?.trim() : undefined;
  return raw ? raw.replace(/^(['"])(.*)\1$/, '$2') : undefined;
}

/**
 * The folders agy reads rules from: the chat folder and each parent, up to and including the repository top. WHY only the chat folder
 * outside a repository: agy documents the walk as "up to the repository root" and nothing for the case without one, so claiming a
 * parent's file would be a guess.
 */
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

/** Whether `file`'s real path lies inside `folder`'s real path (both with links resolved). False when either cannot be resolved. */
async function insideRealFolder(file: string, folder: string): Promise<boolean> {
  try {
    const [rf, rd] = await Promise.all([fsp.realpath(file), fsp.realpath(folder)]);
    return rf.startsWith(rd + path.sep);
  } catch { return false; /* benign: unresolvable = not provably inside, so not listed */ }
}

async function realOr(p: string): Promise<string> { try { return await fsp.realpath(p); } catch { return p; /* benign: compared by its own name */ } }

/** The `.agents/rules/*.md` of one folder that agy puts in every chat. WHY only `always_on`: `model_decision` gives agy a path and a
 *  description only, `glob` and `manual` load later or never, and a file with no `trigger:` is discarded (rules.md). */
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

/** json_configs.md's matching for `exclude` and an inherit's `include_only`: a value without `/` is an exact folder name; with `/` it is a
 *  raw suffix of the item's folder path (a leading `/` anchors it on a segment boundary, which a suffix starting with a separator already
 *  is). WHY the value's `/` turned into the system's separator: the docs write paths with `/`, while the scan's paths use `\` on Windows,
 *  where a plain `/` suffix would never match. `sep` is a parameter only so a test can check the Windows form on any computer. */
export function skillsItemMatches(value: string, folder: string, full: string, sep: string = path.sep): boolean {
  return value.includes('/') ? full.endsWith(value.split('/').join(sep)) : folder === value;
}
/** An entry's `include_only`: an item name, or a subpath under the entry (no leading `/`), matched on a segment boundary. */
export function skillsEntryIncludes(value: string, folder: string, full: string, sep: string = path.sep): boolean {
  return value === folder || full.endsWith(sep + value.split('/').join(sep));
}
const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);

/**
 * The folders a skills.json declares (json_configs.md). Path rules: absolute; `~/` from home; anything else from `base` (the folder
 * holding the `.agents` that declares it), falling back to the repository top when nothing is there. `inherits` are followed (at most
 * four deep, never in a circle) and their `include_only`/`exclude` apply on top. A torn or odd file adds nothing.
 */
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
    // For entries, include_only names items (or subpaths) under the folder; a value starting with `/` or holding `..` is ignored.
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

/** Scan the disk the way agy's documentation says agy does. Runs in the session-discovery worker. Never throws for a missing or
 *  unreadable file (each is simply not listed). `plugins` = agy's own list (only enabled ones bring anything). */
export async function scanAgyDisk(cwd: string, home: string, plugins: AgyPluginInfo[]): Promise<AgyDisk> {
  const dirs = await walkUp(cwd);
  const seen = new Set<string>();
  const once = async (p: string) => { const r = await realOr(p); if (seen.has(r)) return false; seen.add(r); return true; };

  // Narrow to broad while walking, then reversed: the panel lists a chain top folder first, the chat folder last.
  const perDir: string[][] = [];
  for (const dir of dirs) perDir.push([...await filterAsync(AGY_LOOKUP.ruleNames.map((n) => path.join(dir, n)), isFile), ...await alwaysOnRules(dir)]);
  const projectFiles = await filterAsync(perDir.reverse().flat(), once);

  const on = plugins.filter((p) => p.enabled);
  const globalFiles: AgyDisk['globalFiles'] = [
    ...(await filterAsync(AGY_LOOKUP.globalRules.map((parts) => path.join(home, ...parts)), async (p) => await isFile(p) && await once(p))).map((p) => ({ path: p })),
    ...await filterAsync(on.flatMap((p) => p.rules.map((r) => ({ path: path.join(p.path, 'rules', r), plugin: p.name }))), async (f) => await isFile(f.path) && await once(f.path)),
  ];

  // Skills, in agy's own order of precedence (bundled SKILL.md): the walk's folders, then the skills.json of that walk, then the global
  // folders and enabled plugins, then the global skills.json. A name clash keeps the first, as agy does.
  const skills: AgyDiskSkill[] = [];
  const names = new Set<string>();
  // WHY by the name in SKILL.md: agy's name for a skill is its frontmatter `name` (skills.md), which need not match its folder.
  const addOne = async (file: string, folder: string, scope: 'global' | 'project', wanted?: ReadonlySet<string>, root?: string) => {
    if (!await isFile(file)) return;
    // WHY (a folder a skills.json names): such a file can be anywhere a project points, and its text can be read from the panel (also
    // on a phone). Like Claude Code's skills check, its real path, links resolved, must stay inside the real folder that declared it,
    // so a SKILL.md that is a link to some other file is not listed (and so never read).
    if (root && !await insideRealFolder(file, root)) return;
    const text = await head(file);
    const name = frontField(text, 'name') ?? folder;
    // A plugin's list may give either the skill's name or its folder (1.6.1's output does not say which), so either one counts.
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
    // json_configs.md: skills.json is honoured in every `.agents/` folder between the chat folder and the project root.
    for (const entry of await skillsJsonEntries(path.join(dir, '.agents', AGY_LOOKUP.skillsJson), { home, base: dir, repoTop })) {
      await addDir(entry.dir, 'project', entry.keep, undefined, true);
    }
  }
  for (const parts of AGY_LOOKUP.globalSkillDirs) await addDir(path.join(home, ...parts), 'global');
  for (const p of on) await addDir(path.join(p.path, 'skills'), 'global', undefined, new Set(p.skills));
  // WHY no base for the global file: json_configs.md resolves a relative path against "the repository root", which says nothing
  // certain for a file outside every project, so only absolute and `~/` entries of the global file are read.
  for (const entry of await skillsJsonEntries(path.join(home, ...AGY_LOOKUP.globalSkillsJson), { home, base: null, repoTop: null })) {
    await addDir(entry.dir, 'global', entry.keep, undefined, true);
  }

  const mcp = await readJson(path.join(home, ...AGY_LOOKUP.mcpConfig)) as { mcpServers?: Record<string, { disabled?: unknown }> } | null;
  const mcpServers = mcp?.mcpServers && typeof mcp.mcpServers === 'object' && !Array.isArray(mcp.mcpServers)
    ? Object.entries(mcp.mcpServers).map(([name, s]) => ({ name, enabled: !(s && s.disabled === true) }))
    : [];

  const hookPaths: [string, 'global' | 'project'][] = [
    [path.join(home, ...AGY_LOOKUP.globalHooks), 'global'],
    // WHY broad to narrow like the rules: hooks.json sits in a customization root, and those are found by the same walk.
    ...[...dirs].reverse().flatMap((dir) => AGY_LOOKUP.customizationDirs.map((c): [string, 'project'] => [path.join(dir, c, 'hooks.json'), 'project'])),
  ];
  const hookFiles: AgyHookFile[] = [];
  for (const [file, scope] of hookPaths) { const h = await hookFile(file, scope); if (h) hookFiles.push(h); }

  return { projectFiles, globalFiles, skills, mcpServers, hookFiles };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** `agy plugin list --json` output, or null when it is not the list 1.6.1 printed (an error, another version's shape). Entries
 *  without a name or path are dropped rather than guessed at. */
export function parseAgyPluginList(stdout: string): AgyPluginInfo[] | null {
  let raw: unknown;
  try { raw = JSON.parse(stdout); } catch { return null; /* benign: not JSON = not the list */ }
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((p): AgyPluginInfo[] => {
    if (!p || typeof p !== 'object' || typeof p.name !== 'string' || typeof p.path !== 'string') return [];
    return [{ name: p.name, enabled: p.enabled !== false, path: p.path, skills: strings(p.skills), rules: strings(p.rules), mcpServers: strings(p.mcpServers), hooks: strings(p.hooks) }];
  });
}

/**
 * The record the panel draws. `plugins` null = agy's list could not be had (the panel then leaves the group out rather than say
 * "none"); `appServers` = YouCoded's own tool servers for this chat, which we passed to agy ourselves (exact).
 * Skills: once agy has listed its commands, only the skills agy OFFERS are shown (exact), with the folder they came from taken from
 * the disk; whatever else it offers is its own (built in, or set up somewhere the scan does not look). Before that list arrives the disk
 * scan stands in.
 */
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
    // Google's own; never sent over ACP.
    systemPrompt: null,
    systemPromptSections: null,
    projectInstructions: nearest ? { path: nearest, truncated: false, note: null } : null,
    projectInstructionFiles: disk.projectFiles.map((p) => ({ path: p, truncated: false })),
    userInstructions: null,
    globalInstructionFiles: disk.globalFiles.map((f) => ({ path: f.path, truncated: false, ...(f.plugin ? { plugin: f.plugin } : {}) })),
    skills,
    // agy lists its skills to the model itself (name + description, skills.md).
    skillsOffered: true,
    ...(live.commands ? { offeredCommands: live.commands.filter((c) => !onDisk.has(c.name)).map((c) => ({ name: c.name, ...(c.description ? { description: c.description } : {}) })) } : {}),
    // Not ours to list: agy's built-in tools are its own, and a tool server's tools are known only to agy.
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

/** The file behind one of the panel's rows, or null. WHY only from the scan: a row's text may be read on a phone, so the path is never
 *  taken from the request — it must be one this chat's record names. */
export function agyContextFile(disk: AgyDisk, kind: 'project' | 'user' | 'skill', id: string | undefined): string | null {
  if (typeof id !== 'string') return null;
  if (kind === 'project') return disk.projectFiles.includes(id) ? id : null;
  if (kind === 'user') return disk.globalFiles.some((f) => f.path === id) ? id : null;
  if (kind === 'skill') return disk.skills.find((s) => s.name === id)?.file ?? null;
  return null;
}
