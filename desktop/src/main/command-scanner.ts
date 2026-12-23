import * as fs from 'fs';
import * as path from 'path';
import type { CommandEntry } from '../shared/types';
import { pluginsRoot } from './plugin-home';

/** Folders in `dir`: links and the installer's dot-named half-finished copies are not plugins. */
async function foldersIn(dir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  } catch { return []; } // benign: a folder that is missing or unlistable offers no commands
}

/** Every plugin whose commands are offered. WHY pluginsRoot() as well as Claude Code's marketplaces: our own plugins
 *  live there, and their old addresses are only links, which a real-folders walk skips. */
export async function commandPluginDirs(claudeDir: string): Promise<Array<{ slug: string; root: string }>> {
  const marketplaces = path.join(claudeDir, 'plugins', 'marketplaces');
  const parents = [pluginsRoot(), ...(await foldersIn(marketplaces)).map((m) => path.join(marketplaces, m, 'plugins'))];
  const found = new Map<string, string>(); // folder -> slug; before the move pluginsRoot() is one of the marketplaces
  for (const parent of parents) {
    for (const slug of await foldersIn(parent)) found.set(path.join(parent, slug), slug);
  }
  return [...found].map(([root, slug]) => ({ slug, root }));
}

// One CommandEntry per `.md` file in `dir`: name from the file stem, description from the frontmatter.
export function scanCommandsFromDir(dir: string): CommandEntry[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: CommandEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const stem = entry.name.slice(0, -3);
    let description = '';
    try {
      const raw = fs.readFileSync(path.join(dir, entry.name), 'utf8');
      description = extractFrontmatterDescription(raw);
    } catch {
      // ignore unreadable files
    }
    out.push({
      name: `/${stem}`,
      description,
      source: 'filesystem',
      clickable: true,
    });
  }
  return out;
}

// Scans a plugin's `commands/` folder, namespaced by slug: `/superpowers:brainstorm`.
export function scanPluginCommandsDir(pluginDir: string, pluginSlug: string): CommandEntry[] {
  const commandsDir = path.join(pluginDir, 'commands');
  const raw = scanCommandsFromDir(commandsDir);
  return raw.map((entry) => ({
    ...entry,
    name: `/${pluginSlug}:${entry.name.slice(1)}`,
  }));
}

// Not a YAML parser: `description` is a simple scalar in plugin command files. '' if absent.
function extractFrontmatterDescription(content: string): string {
  // Windows-authored files: CRLF would break the fence detection and leave \r in values.
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---')) return '';
  const end = normalized.indexOf('\n---', 3);
  if (end === -1) return '';
  const block = normalized.slice(3, end);
  const match = block.match(/^\s*description\s*:\s*(.+?)\s*$/m);
  if (!match) return '';
  let value = match[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  return value;
}
