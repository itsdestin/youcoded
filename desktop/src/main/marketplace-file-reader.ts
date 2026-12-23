// Reads a plugin's skill / command / agent markdown for the in-app viewer: the installed copy, else raw GitHub.
// Searched rather than assumed, because some installs still use layered core/ life/ productivity/ folders.

import fs from 'fs';
import path from 'path';
import os from 'os';
import type { SkillEntry } from '../shared/types';
import { pluginsRoot } from './plugin-home';

export type ComponentKind = 'skill' | 'command' | 'agent';

export interface ReadComponentArgs {
  pluginId: string;
  kind: ComponentKind;
  name: string;
}

export interface ReadComponentResult {
  content: string;
  source: 'local' | 'remote';
  path: string; // for display / debugging only
}

const CLAUDE_PLUGINS_ROOT = path.join(os.homedir(), '.claude', 'plugins');
const REGISTRY_BASE = `https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/${process.env.YOUCODED_MARKETPLACE_BRANCH || 'master'}`;

// Async throughout: a disk walk must not block the main thread.
const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);

async function resolvePluginDir(id: string): Promise<string | null> {
  // Legacy installs sit directly under ~/.claude/plugins.
  const topLevel = path.join(CLAUDE_PLUGINS_ROOT, id);
  if (await exists(topLevel)) return topLevel;
  const marketplace = path.join(pluginsRoot(), id);
  if (await exists(marketplace)) return marketplace;
  return null;
}

function relativePathsFor(kind: ComponentKind, name: string): string[] {
  if (kind === 'skill') return [`skills/${name}/SKILL.md`];
  if (kind === 'command') return [`commands/${name}.md`];
  return [`agents/${name}.md`];
}

// Depth 4 covers the layered layouts without wandering into deep trees.
async function findLocalFile(rootDir: string, relative: string, maxDepth = 4): Promise<string | null> {
  const direct = path.join(rootDir, relative);
  if (await exists(direct)) return direct;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const sub = path.join(dir, entry.name);
      const candidate = path.join(sub, relative);
      if (await exists(candidate)) return candidate;
      queue.push({ dir: sub, depth: depth + 1 });
    }
  }
  return null;
}

// Candidates in order: flat, then the layered prefixes.
function buildRemoteCandidates(entry: SkillEntry, relative: string): string[] {
  const prefixes = ['', 'core/', 'life/', 'productivity/'];

  if (entry.sourceType === 'local' && entry.sourceRef) {
    return prefixes.map(p => `${REGISTRY_BASE}/${entry.sourceRef}/${p}${relative}`);
  }

  if ((entry.sourceType === 'url' || entry.sourceType === 'git-subdir') && entry.sourceRef) {
    const parsed = parseGithubRepo(entry.sourceRef);
    if (!parsed) return [];
    const subdir = entry.sourceType === 'git-subdir' && entry.sourceSubdir
      ? `${entry.sourceSubdir.replace(/\/$/, '')}/` : '';
    const base = `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${parsed.branch}`;
    return prefixes.map(p => `${base}/${subdir}${p}${relative}`);
  }

  return [];
}

function parseGithubRepo(url: string): { owner: string; repo: string; branch: string } | null {
  // https://github.com/<owner>/<repo>(.git)(#branch)
  const m = url.match(/github\.com\/([^/]+)\/([^/#]+?)(?:\.git)?(?:#(.+))?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], branch: m[3] || 'master' };
}

export async function readComponent(
  args: ReadComponentArgs,
  fetchIndex: () => Promise<SkillEntry[]>,
): Promise<ReadComponentResult> {
  const { pluginId, kind, name } = args;
  // No plugin means the person's own skill, named by its folder. A plain name only, as this is joined into a path.
  // Never matched by name alone: a store plugin of the same name would show their file as its own.
  if (!pluginId) {
    const own = path.join(os.homedir(), '.claude', 'skills', name, 'SKILL.md');
    if (kind !== 'skill' || /[\\/]|^\./.test(name) || !(await exists(own))) throw new Error(`Skill not found: ${name}`);
    return { content: await fs.promises.readFile(own, 'utf8'), source: 'local', path: own };
  }
  const relatives = relativePathsFor(kind, name);

  // Local first: works offline.
  const installDir = await resolvePluginDir(pluginId);
  if (installDir) {
    for (const rel of relatives) {
      const hit = await findLocalFile(installDir, rel);
      if (hit) {
        const content = await fs.promises.readFile(hit, 'utf8');
        return { content, source: 'local', path: hit };
      }
    }
  }

  const index = await fetchIndex();
  const entry = index.find(e => e.id === pluginId);
  if (!entry) throw new Error(`Plugin not found in marketplace: ${pluginId}`);

  for (const rel of relatives) {
    const candidates = buildRemoteCandidates(entry, rel);
    for (const url of candidates) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) {
          const content = await res.text();
          return { content, source: 'remote', path: url };
        }
      } catch { /* try next */ }
    }
  }

  throw new Error(`File not found: ${kind} "${name}" in ${pluginId}`);
}
