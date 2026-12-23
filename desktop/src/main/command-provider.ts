import * as os from 'os';
import * as path from 'path';
import type { CommandEntry, SkillEntry } from '../shared/types';
import { YOUCODED_COMMANDS, expandWithAliases } from './youcoded-commands';
import { CC_BUILTIN_COMMANDS } from './cc-builtin-commands';
import { commandPluginDirs, scanCommandsFromDir, scanPluginCommandsDir } from './command-scanner';

// Precedence for name collisions: YouCoded (native UI) beats filesystem,
// which beats CC built-in. A command whose name matches an existing skill
// is dropped entirely (avoids double-listing skill-backed CC commands like
// /review, /init, /security-review that ship as skills).
export function mergeCommandSources(
  youcoded: CommandEntry[],
  filesystem: CommandEntry[],
  ccBuiltin: CommandEntry[],
  skills: SkillEntry[],
): CommandEntry[] {
  const skillNames = new Set<string>(skills.map((s) => `/${s.displayName}`));

  const byName = new Map<string, CommandEntry>();
  // Insert in reverse precedence so higher-precedence sources overwrite.
  for (const entry of ccBuiltin)  byName.set(entry.name, entry);
  for (const entry of filesystem) byName.set(entry.name, entry);
  for (const entry of youcoded)   byName.set(entry.name, entry);

  for (const skillName of skillNames) byName.delete(skillName);

  return Array.from(byName.values());
}

export class CommandProvider {
  private cache: CommandEntry[] | null = null;
  // A project switch or an edit under ~/.claude/commands fires no invalidateCache(), hence folder + age.
  private cacheCwd: string | null = null;
  private cacheAt = 0;
  private static readonly CACHE_TTL_MS = 2000;
  private getSkills: () => Promise<SkillEntry[]>;
  private getProjectCwd: () => string | null;

  constructor(
    getSkills: () => Promise<SkillEntry[]>,
    getProjectCwd: () => string | null,
  ) {
    this.getSkills = getSkills;
    this.getProjectCwd = getProjectCwd;
  }

  invalidateCache(): void {
    this.cache = null;
  }

  async getCommands(): Promise<CommandEntry[]> {
    const cwd = this.getProjectCwd();
    if (
      this.cache &&
      this.cacheCwd === cwd &&
      Date.now() - this.cacheAt < CommandProvider.CACHE_TTL_MS
    ) return this.cache;

    const home = os.homedir();
    const claudeDir = path.join(home, '.claude');

    const youcoded = expandWithAliases(YOUCODED_COMMANDS);

    const user = scanCommandsFromDir(path.join(claudeDir, 'commands'));
    const project = cwd ? scanCommandsFromDir(path.join(cwd, '.claude', 'commands')) : [];
    const plugin = (await commandPluginDirs(claudeDir, cwd ?? undefined)).flatMap((p) => scanPluginCommandsDir(p.root, p.slug));
    const filesystem = [...user, ...project, ...plugin];

    const skills = await this.getSkills();
    this.cache = mergeCommandSources(youcoded, filesystem, CC_BUILTIN_COMMANDS, skills);
    this.cacheCwd = cwd;
    this.cacheAt = Date.now();
    return this.cache;
  }
}
