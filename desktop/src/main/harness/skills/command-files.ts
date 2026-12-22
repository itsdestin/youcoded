// A person's own slash commands (`commands/*.md`) in a YouCoded-engine chat. Claude Code reads these itself; here the
// app does. The folders are the same ones command-provider.ts lists in the drawer.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  fillPluginRoot, SkillAmbiguous, stripFrontmatter, type LoadedSkill, type SkillCatalog,
} from './skill-catalog';

class CommandUnreadable extends Error {
  constructor(public readonly id: string, public readonly file: string, public readonly code: string) {
    super(`The command '/${id}' could not be read: ${file} (${code})`);
    this.name = 'CommandUnreadable';
  }
}

class CommandNeedsClaudeCode extends Error {
  constructor(public readonly id: string) {
    super(`The command '/${id}' has shell lines that only Claude Code runs.`);
    this.name = 'CommandNeedsClaudeCode';
  }
}

// Claude Code runs !`cmd` and ```! blocks by itself, before the model sees the text. Nothing here runs a command file,
// and sending the text without its output would ask the model to act on what it was never shown.
const RUNS_SHELL = /(^|\s)!`[^`\n]+`|^[ \t]*```!/m;

interface CommandFile { name: string; file: string; pluginRoot?: string }

async function entriesOf(dir: string): Promise<fs.Dirent[]> {
  // benign: a folder that is missing or unlistable offers no commands, in the drawer too.
  try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

// Real files only: a link inside a downloaded project could otherwise hand any file on the computer to the model.
async function commandsIn(dir: string, prefix = '', pluginRoot?: string): Promise<CommandFile[]> {
  return (await entriesOf(dir))
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => ({ name: `${prefix}${e.name.slice(0, -3)}`, file: path.join(dir, e.name), pluginRoot }));
}

/** In the order they win: the project's, your own, then plugins'. */
async function commandFiles(cwd: string, claudeDir: string): Promise<CommandFile[]> {
  const out = [
    ...await commandsIn(path.join(cwd, '.claude', 'commands')),
    ...await commandsIn(path.join(claudeDir, 'commands')),
  ];
  const marketplaces = path.join(claudeDir, 'plugins', 'marketplaces');
  for (const market of (await entriesOf(marketplaces)).filter((e) => e.isDirectory())) {
    const plugins = path.join(marketplaces, market.name, 'plugins');
    for (const plugin of (await entriesOf(plugins)).filter((e) => e.isDirectory())) {
      const root = path.join(plugins, plugin.name);
      out.push(...await commandsIn(path.join(root, 'commands'), `${plugin.name}:`, root));
    }
  }
  return out;
}

async function readCommand(command: CommandFile, args: string): Promise<LoadedSkill> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(command.file, 'utf8');
  } catch (err: any) {
    throw new CommandUnreadable(command.name, command.file, err?.code ?? err?.message ?? 'unknown error');
  }
  let body = stripFrontmatter(raw.replace(/^\uFEFF/, '')).trim();
  if (RUNS_SHELL.test(body)) throw new CommandNeedsClaudeCode(command.name);
  if (command.pluginRoot) body = fillPluginRoot(body, command.pluginRoot);
  // A function, so `$&` and the like in what was typed stay as typed.
  body = body.replace(/\$ARGUMENTS(?!\[)/g, () => args);
  return { id: command.name, displayName: command.name, description: '', body, file: command.file };
}

/** What `/name` means here: a skill of that exact name, else a command file, else a plugin's by its bare name. */
export async function loadInvocation(
  catalog: SkillCatalog, name: string, opts: { cwd: string; args?: string; claudeDir?: string },
): Promise<LoadedSkill> {
  if (catalog.list().some((s) => s.id === name)) return catalog.load(name);
  // Matched against what is on disk, never joined into a path: the name can come from another device.
  const files = await commandFiles(opts.cwd, opts.claudeDir ?? path.join(os.homedir(), '.claude'));
  const args = opts.args ?? '';
  // Any case: the typed command word arrives lowercased.
  const lower = name.toLowerCase();
  const exact = files.find((f) => f.name === name) ?? files.find((f) => f.name.toLowerCase() === lower);
  if (exact) return readCommand(exact, args);
  try {
    return catalog.load(name);
  } catch (err: any) {
    if (err?.name !== 'SkillNotFound') throw err;
    const bare = files.filter((f) => f.pluginRoot && f.name.slice(f.name.indexOf(':') + 1).toLowerCase() === lower);
    const names = [...new Set(bare.map((f) => f.name))];
    if (names.length > 1) throw new SkillAmbiguous(name, names);
    if (!bare.length) throw err;
    return readCommand(bare[0], args);
  }
}
