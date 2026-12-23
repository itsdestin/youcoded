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

async function jsonIn(file: string): Promise<Record<string, any>> {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')) ?? {}; }
  catch { return {}; } // benign: a missing or damaged file enables nothing
}

/** Every plugin whose commands are offered: ours that are not turned off, and others Claude Code has both installed
 *  and enabled. WHY not every folder under marketplaces/: Claude Code keeps a marketplace's whole catalogue there,
 *  so "/" listed commands from plugins nobody installed. */
export async function commandPluginDirs(claudeDir: string, cwd?: string): Promise<Array<{ slug: string; root: string }>> {
  const settings = [path.join(claudeDir, 'settings.json')];
  if (cwd) settings.push(path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
  const enabled: Record<string, unknown> = {};
  for (const file of settings) Object.assign(enabled, (await jsonIn(file)).enabledPlugins);

  const found = new Map<string, string>(); // folder -> slug
  const ours = pluginsRoot();
  for (const slug of await foldersIn(ours)) {
    if (enabled[`${slug}@youcoded`] !== false) found.set(path.join(ours, slug), slug);
  }
  const installed = (await jsonIn(path.join(claudeDir, 'plugins', 'installed_plugins.json'))).plugins ?? {};
  for (const [key, entries] of Object.entries(installed)) {
    const [slug, marketplace] = key.split('@');
    // Ours are the folders above; installed_plugins.json may name them by their old, linked address.
    if (marketplace === 'youcoded' || enabled[key] !== true) continue;
    const root = (Array.isArray(entries) ? entries : [entries]).find((e: any) => e?.installPath)?.installPath;
    if (typeof root === 'string') found.set(root, slug);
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
