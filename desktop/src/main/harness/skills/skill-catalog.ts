// Skill loading for the native harness: scanSkills() discovers, this reads the
// instructions. The one place that knows <skillDir>/SKILL.md.
// A person's command files are command-files.ts.
import * as fs from 'fs';
import * as path from 'path';
import { scanProjectSkills, scanSkills } from '../../skill-scanner';
import { hostOs } from '../../headless/host-bridge';
import { toPosix } from '../tools/guards';
import { PAGES_PLUGIN_ID } from '../../../shared/bundled-plugins';
import type { SkillEntry } from '../../../shared/types';

export interface LoadedSkill {
  id: string; displayName: string; description: string; body: string;
  /** The SKILL.md (or command file) that was read, so the UI can open the real file. */
  file: string;
}

export interface SkillCatalog {
  /** id + description only: it rides in the tool schema on EVERY turn. */
  list(): Array<{ id: string; description: string }>;
  load(id: string): LoadedSkill;
  /** Project folder vs installed, for the "What the assistant was given" panel.
  *  Separate from list(), which must stay id + description. */
  scopeOf?(id: string): 'global' | 'project' | undefined;
  /** Looks for skills again, so one installed or written mid-chat can be used. Called after a miss. */
  refresh?(): Promise<void>;
}

export class SkillNotFound extends Error {
  constructor(public readonly id: string, public readonly known: string[]) {
    // Name what IS available, so the model does not guess ids.
    super(`No skill named '${id}'. Available skills: ${known.length ? known.join(', ') : '(none installed)'}.`);
    this.name = 'SkillNotFound';
  }
}

export class SkillAmbiguous extends Error {
  constructor(public readonly name: string, public readonly matches: string[]) {
    // Picking one silently would run the wrong plugin's skill. Naming both lets
    // the user qualify it, which the exact-match path already accepts.
    super(`Several plugins provide a skill called '${name}': ${matches.join(', ')}. Use the full name to pick one.`);
    this.name = 'SkillAmbiguous';
  }
}


// Both ways a plugin writes it; never the start of a longer variable name.
const PLUGIN_ROOT_TOKEN = /\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])/g;
export class SkillUnreadable extends Error {
  constructor(public readonly id: string, public readonly cause: string) {
    // Surface the real reason, never a guess.
    super(`The skill '${id}' is installed but its instructions could not be read: ${cause}`);
    this.name = 'SkillUnreadable';
  }
}

/** Claude Code fills ${CLAUDE_PLUGIN_ROOT} in a plugin's skills and commands, so we must too. */
export function fillPluginRoot(body: string, pluginRoot: string): string {
  // Forward slashes: bash eats the backslashes of an unquoted Windows path.
  const root = toPosix(pluginRoot);
  return body.replace(PLUGIN_ROOT_TOKEN, () => root);
}

/** Drop YAML frontmatter. The model needs the instructions; the metadata is ours. */
export function stripFrontmatter(raw: string): string {
  if (!raw.startsWith('---')) return raw;
  const end = raw.indexOf('\n---', 3);
  if (end === -1) return raw;              // unterminated block — keep the text rather than eat the file
  const afterFence = raw.indexOf('\n', end + 1);
  return afterFence === -1 ? '' : raw.slice(afterFence + 1);
}

export function createSkillCatalog(
  entries?: SkillEntry[], projectCwd?: string, rescan?: () => Promise<SkillEntry[]>,
): SkillCatalog {
  // Project skills win only in this catalog; the global scanner has no cwd.
  const scan = () => [
    ...(projectCwd ? scanProjectSkills(projectCwd) : []),
    ...scanSkills(),
  ].filter((entry, index, all) => all.findIndex((other) => other.id === entry.id) === index);
  // A page builder installed by an earlier iPhone build is not offered either (bundled-plugins.ts).
  const offered = (list: SkillEntry[]) => list.filter((entry) => !(hostOs() === 'ios' && entry.pluginName === PAGES_PLUGIN_ID));
  let discovered = offered(entries ?? scan());
  let byId = new Map(discovered.map((e) => [e.id, e]));
  // A fixed list handed in with no way to look again stays fixed.
  const again = rescan ?? (entries ? undefined : async () => scan());
  return {
    ...(again ? {
      async refresh() {
        discovered = offered(await again());
        byId = new Map(discovered.map((e) => [e.id, e]));
      },
    } : {}),
    list: () => discovered.map((e) => ({ id: e.id, description: e.description })),
    scopeOf: (id) => { const e = byId.get(id); return e ? (e.source === 'project' ? 'project' : 'global') : undefined; },
    load(id: string): LoadedSkill {
      // Exact id, then BARE NAME: plugin skills are namespaced `<plugin>:<skill>`, but
      // users and ThemeScreen's button type `/theme-builder`.
      let entry = byId.get(id);
      if (!entry) {
        const qualified = discovered.filter((e) => e.id.slice(e.id.lastIndexOf(':') + 1) === id);
        // Ambiguity is refused: picking one would run the wrong plugin's code.
        if (qualified.length > 1) throw new SkillAmbiguous(id, qualified.map((e) => e.id));
        entry = qualified[0];
      }
      // The typed command word arrives lowercased.
      entry ??= discovered.find((e) => e.id.toLowerCase() === id.toLowerCase());
      if (!entry) throw new SkillNotFound(id, [...byId.keys()]);
      if (!entry.skillDir) throw new SkillUnreadable(id, 'it has no installed directory on this machine');
      const file = path.join(entry.skillDir, 'SKILL.md');
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (err: any) {
        throw new SkillUnreadable(id, `${file} could not be read (${err?.code ?? err?.message ?? 'unknown error'})`);
      }
      const pluginRoot = path.dirname(path.dirname(entry.skillDir));
      const body = fillPluginRoot(stripFrontmatter(raw).trim(), pluginRoot);
      // entry.id, not the requested name: callers label with what actually ran.
      return { id: entry.id, displayName: entry.displayName, description: entry.description, body, file };
    },
  };
}
