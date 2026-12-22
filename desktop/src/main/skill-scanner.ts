import fs from 'fs';
import path from 'path';
import os from 'os';
import { SkillEntry } from '../shared/types';
import { isFirstPartyPluginName } from '../shared/first-party-plugin';

/**
 * Installed skills, in passes:
 *   1. `~/.claude/plugins/<slug>/skills/` (any dir with plugin.json)
 *   2. `~/.claude/plugins/installed_plugins.json` (Claude Code installs, any `installPath`)
 *   3. `~/.claude/skills/` (user-authored, source: 'self')
 *
 * Project `.claude/skills/` are scanProjectSkills() only; a project cwd must never enter this
 * global cacheable list. `skill-registry.json` only enriches what is on disk, never adds entries.
 */
export function scanSkills(): SkillEntry[] {
  const registry = loadCuratedRegistry();
  const discoveredIds = new Set<string>();
  const skills: SkillEntry[] = [];

  // Curated metadata wins when present.
  function addSkill(
    id: string,
    fallbackName: string,
    fallbackDesc: string,
    inferredSource: 'self' | 'project' | 'plugin',
    pluginName?: string,
    // Folder of SKILL.md, for the native harness to load. Applied AFTER the curated spread:
    // curated data does not know where this machine installed it.
    skillDir?: string,
    // From readSkillMeta, to avoid another blocking file call. True for commands/ folders, which
    // need no SKILL.md.
    readable = true,
  ) {
    if (discoveredIds.has(id)) return;
    discoveredIds.add(id);
    // Listed with a mark rather than failing only when run.
    const unreadable = !readable ? { unreadable: true as const } : {};

    const curated = registry[id];
    if (curated) {
      skills.push({
        id,
        ...curated,
        type: curated.type || 'plugin',
        visibility: curated.visibility || 'published',
        pluginName,
        skillDir,
        ...unreadable,
      } as SkillEntry);
    } else {
      skills.push({
        id,
        displayName: fallbackName.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
        description: fallbackDesc || `Run the ${fallbackName} skill`,
        category: 'other',
        prompt: `/${id}`,
        source: inferredSource,
        type: 'plugin',
        visibility: 'published',
        pluginName,
        skillDir,
        ...unreadable,
      });
    }
  }

  const claudeDir = path.join(os.homedir(), '.claude');
  const pluginsDir = path.join(claudeDir, 'plugins');

  // ── Pass 1: generic plugin scan ──────────────────────────────────────────
  try {
    const pluginEntries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    for (const pluginEntry of pluginEntries) {
      if (!pluginEntry.isDirectory()) continue;
      const pluginRoot = path.join(pluginsDir, pluginEntry.name);
      const hasManifest =
        fs.existsSync(path.join(pluginRoot, 'plugin.json')) ||
        fs.existsSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'));
      if (!hasManifest) continue;

      const skillsDir = path.join(pluginRoot, 'skills');
      try {
        const skillEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
        for (const e of skillEntries) {
          if (e.isDirectory() || e.isSymbolicLink()) {
            // First-party plugins keep the bare id: saved favourites and curated defaults use it.
            const skillId = isFirstPartyPluginName(pluginEntry.name)
              ? e.name
              : `${pluginEntry.name}:${e.name}`;
            // The "YC" badge keys on pluginName, not source.
            const source = 'plugin';
            const skillDir = path.join(skillsDir, e.name);
            const meta = readSkillMeta(path.join(skillDir, 'SKILL.md'));
            addSkill(skillId, e.name, meta.description || '', source, pluginEntry.name, skillDir, meta.readable);
          }
        }
      } catch {}
    }
  } catch {}

  // ── Pass 2: installed_plugins.json (CLI-installed plugins) ───────────────
  try {
    const installedPath = path.join(pluginsDir, 'installed_plugins.json');
    const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    const plugins = installed.plugins || {};

    for (const [pluginKey, versions] of Object.entries(plugins) as Array<[string, any[]]>) {
      const latest = versions[0];
      if (!latest?.installPath) continue;
      const installPath = latest.installPath;
      const pluginSlug = pluginKey.split('@')[0];

      const skillsDir = path.join(installPath, 'skills');
      try {
        const skillEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
        for (const entry of skillEntries) {
          if (entry.isDirectory()) {
            const skillId = `${pluginSlug}:${entry.name}`;
            const skillDir = path.join(skillsDir, entry.name);
            const meta = readSkillMeta(path.join(skillDir, 'SKILL.md'));
            addSkill(skillId, entry.name, meta.description || '', 'plugin', pluginSlug, skillDir, meta.readable);
          }
        }
      } catch {}

      const commandsDir = path.join(installPath, 'commands');
      try {
        const cmdEntries = fs.readdirSync(commandsDir, { withFileTypes: true });
        for (const entry of cmdEntries) {
          if (entry.isDirectory()) {
            const cmdId = `${pluginSlug}:${entry.name}`;
            const cmdDir = path.join(commandsDir, entry.name);
            // A slash command may hold no SKILL.md; its folder is still recorded.
            const meta = readSkillMeta(path.join(cmdDir, 'SKILL.md'));
            addSkill(cmdId, entry.name, meta.description || '', 'plugin', pluginSlug, cmdDir);
          }
        }
      } catch {}
    }
  } catch {}

  // ── Pass 3: user-authored skills under ~/.claude/skills/ ─────────────────
  // Mirrors from the old layout (symlinks, or names a first-party plugin ships) are not user skills.
  try {
    const userSkillsDir = path.join(claudeDir, 'skills');
    const firstPartyPluginDirs = readdirSafe(pluginsDir)
      .filter(d => d.isDirectory() && isFirstPartyPluginName(d.name))
      .map(d => path.join(pluginsDir, d.name));

    for (const entry of readdirSafe(userSkillsDir)) {
      // Hidden folders (".trash") are never skills.
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillDir = path.join(userSkillsDir, entry.name);

      try { if (fs.lstatSync(skillDir).isSymbolicLink()) continue; } catch { continue; }

      const isToolkitMirror = firstPartyPluginDirs.some(p =>
        fs.existsSync(path.join(p, 'skills', entry.name)),
      );
      if (isToolkitMirror) continue;

      // A plugin of the same id wins.
      if (discoveredIds.has(entry.name)) continue;

      const meta = readSkillMeta(path.join(skillDir, 'SKILL.md'));
      // No SKILL.md: not a skill (Claude Code skips it too). Present but unreadable: a broken one.
      if (meta.missing) continue;
      discoveredIds.add(entry.name);
      skills.push({
        id: entry.name,
        displayName: meta.name || entry.name.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
        description: meta.description || '',
        category: 'other',
        prompt: `/${entry.name}`,
        source: 'self',
        type: 'plugin',
        visibility: 'private',
        skillDir,
        ...(meta.readable ? {} : { unreadable: true as const }),
      });
    }
  } catch {}

  return skills;
}

/** Project skills are session-scoped, never app-wide inventory. */
export function scanProjectSkills(projectCwd: string): SkillEntry[] {
  const projectSkillsDir = path.join(projectCwd, '.claude', 'skills');
  const skills: SkillEntry[] = [];
  for (const entry of readdirSafe(projectSkillsDir)) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(projectSkillsDir, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    const meta = readSkillMeta(skillFile);
    skills.push({
      id: entry.name,
      displayName: meta.name || entry.name.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
      description: meta.description || '',
      category: 'other',
      prompt: `/${entry.name}`,
      source: 'project',
      type: 'plugin',
      visibility: 'private',
      skillDir,
    });
  }
  return skills;
}

function loadCuratedRegistry(): Record<string, Omit<SkillEntry, 'id'>> {
  try {
    const registryPath = path.join(__dirname, '..', 'renderer', 'data', 'skill-registry.json');
    return JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  } catch {
    try {
      const devPath = path.join(__dirname, '..', '..', 'src', 'renderer', 'data', 'skill-registry.json');
      return JSON.parse(fs.readFileSync(devPath, 'utf8'));
    } catch {
      console.warn('[skill-scanner] skill-registry.json not found in prod or dev paths');
      return {};
    }
  }
}

function readdirSafe(dir: string): fs.Dirent[] {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

/** SKILL.md `name` and `description`. `missing` (ENOENT) means not a skill; `readable: false` alone
 *  means a broken one. */
function readSkillMeta(skillMdPath: string): { name?: string; description?: string; readable: boolean; missing?: boolean } {
  try {
    // Check the file kind BEFORE reading: a named pipe would block this sync read forever.
    if (!fs.statSync(skillMdPath).isFile()) return { readable: false };
    const raw = fs.readFileSync(skillMdPath, 'utf8');
    const fm = /^---\s*\n([\s\S]*?)\n---/m.exec(raw);
    if (!fm) return { readable: true };
    const body = fm[1];
    const name = /^name:\s*["']?([^"'\n]+)["']?\s*$/m.exec(body)?.[1]?.trim();
    return { name, description: readFrontmatterDescription(body), readable: true };
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { readable: false, missing: true } : { readable: false };
  }
}

// `description:` may be a YAML block scalar (`>` or `|`): join its indented lines.
function readFrontmatterDescription(body: string): string | undefined {
  // Drop every \r first: `.` does not match it, which loses CRLF descriptions.
  const lines = body.replace(/\r/g, '').split('\n');
  const idx = lines.findIndex((l) => /^description:\s*/.test(l));
  if (idx === -1) return undefined;
  const inline = /^description:\s*(.*)$/.exec(lines[idx])?.[1]?.trim() ?? '';
  if (!/^[|>][+-]?\d*$/.test(inline)) {
    return inline.replace(/^["']|["']$/g, '').trim() || undefined;
  }
  const collected: string[] = [];
  for (let i = idx + 1; i < lines.length && /^\s+\S/.test(lines[i]); i++) {
    collected.push(lines[i].trim());
  }
  return collected.join(' ').trim() || undefined;
}
