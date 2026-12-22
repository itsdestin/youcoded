import fs from 'fs';
import path from 'path';
import os from 'os';
import { mutateSettings } from './claude-settings';
import { atomicWriteSync } from './atomic-write';
import { isRecord, readStoreFile } from './store-file';
import { log } from './logger';
import { hasMoved, legacyMarketplaceRoot, linkOldAddress, markMoved, marketplaceRoot, movePlugins, pluginsRoot, setAsideRemoved } from './plugin-home';
import { marketplaceHome } from './plugin-files';

/**
 * Claude Code Registry Integration.
 *
 * Claude Code (v2.1.x) does NOT filesystem-scan `~/.claude/plugins/`. Its loader iterates
 * `enabledPlugins` in `~/.claude/settings.json` and resolves each entry through four registries:
 *
 *   1. ~/.claude/settings.json           → enabledPlugins: { "id@marketplace": true }
 *   2. ~/.claude/installed_plugins.json  → v2: { plugins: { "id@marketplace": [{ installPath, ... }] } }
 *   3. ~/.claude/known_marketplaces.json → { "marketplace": { source, installLocation, ... } }
 *   4. <installLocation>/.claude-plugin/marketplace.json → { name, owner, plugins: [{ name, source, ... }] }
 *
 * If any is missing, /reload-plugins silently reports "0 new plugins". It also requires the
 * plugin to live at `<marketplaceInstallLocation>/<source>` (no fallback to `installPath`),
 * so installs go under the marketplace's own plugins/ subtree (plugin-home.ts says which folder that is).
 */

// --- Paths ---
//
// Claude Code's plugin cache dir is `~/.claude/plugins/`, NOT `~/.claude/`: the CLI never reads
// these registries one level up. Only settings.json lives at `~/.claude/`.

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PLUGIN_CACHE_DIR = path.join(CLAUDE_DIR, 'plugins');

const YOUCODED_MARKETPLACE_ID = 'youcoded';

/** Does this directory carry a plugin.json manifest, in either standard layout? */
function hasPluginManifest(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'plugin.json')) ||
    fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json'))
  );
}

/**
 * Every installed plugin directory, from two roots: top-level children of PLUGIN_CACHE_DIR
 * (legacy and other tools' installs) and the app's plugins folder. Dot directories are skipped:
 * upgrades leave `.upgrade-*`/`.old-*` copies there, which would register duplicate hooks.
 */
export function listInstalledPluginDirs(): string[] {
  const dirs: string[] = [];

  if (fs.existsSync(PLUGIN_CACHE_DIR)) {
    for (const entry of fs.readdirSync(PLUGIN_CACHE_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'marketplaces') continue;
      const candidate = path.join(PLUGIN_CACHE_DIR, entry.name);
      if (hasPluginManifest(candidate)) {
        dirs.push(candidate);
      }
    }
  }

  const root = pluginsRoot();
  if (fs.existsSync(root)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue;
      const candidate = path.join(root, entry.name);
      if (hasPluginManifest(candidate)) {
        dirs.push(candidate);
      }
    }
  }

  return dirs;
}

const marketplaceManifest = () => path.join(marketplaceRoot(), '.claude-plugin', 'marketplace.json');
const KNOWN_MARKETPLACES = path.join(PLUGIN_CACHE_DIR, 'known_marketplaces.json');
const INSTALLED_PLUGINS = path.join(PLUGIN_CACHE_DIR, 'installed_plugins.json');

// --- Key helpers ---

/** The @-qualified key Claude Code uses in enabledPlugins & installed_plugins.json. */
function pluginKey(id: string): string {
  return `${id}@${YOUCODED_MARKETPLACE_ID}`;
}

/** Absolute install dir for a plugin under our marketplace. */
export function pluginInstallDir(id: string): string {
  return path.join(pluginsRoot(), id);
}

function writeJson(file: string, data: unknown): void {
  atomicWriteSync(file, JSON.stringify(data, null, 2));
}

// --- known_marketplaces.json ---

interface KnownMarketplaceEntry {
  source: any;
  installLocation: string;
  lastUpdated: string;
  autoUpdate?: boolean;
}

/**
 * Ensures our marketplace is listed in known_marketplaces.json. Preserves any
 * other marketplaces the user has added via Claude Code's native /plugin flow.
 */
function ensureMarketplaceRegistered(): void {
  const now = new Date().toISOString();
  const existing: Record<string, KnownMarketplaceEntry> = readStoreFile(KNOWN_MARKETPLACES) ?? {};

  // Only write if missing or the installLocation has drifted (moved home, or an older app put it back)
  const root = marketplaceRoot();
  const current = existing[YOUCODED_MARKETPLACE_ID];
  if (current && current.installLocation === root) return;

  existing[YOUCODED_MARKETPLACE_ID] = {
    // `autoUpdate: false` — we manage marketplace.json ourselves, don't let
    // Claude Code try to refetch it over the network.
    // 'directory' makes Claude Code read our folder in place instead of copying or re-cloning it.
    source: hasMoved() ? { source: 'directory', path: root } : { source: 'github', repo: 'itsdestin/wecoded-marketplace' },
    installLocation: root,
    lastUpdated: now,
    autoUpdate: false,
  };

  writeJson(KNOWN_MARKETPLACES, existing);
}

// --- marketplace.json (our marketplace's own manifest) ---

interface MarketplacePluginEntry {
  name: string;
  source: string;
  description?: string;
  version?: string;
  category?: string;
  author?: { name: string };
  strict?: boolean;
}

interface MarketplaceManifest {
  name: string;
  owner: { name: string; url?: string };
  plugins: MarketplacePluginEntry[];
  metadata?: { version?: string };
}

function readMarketplaceManifest(): MarketplaceManifest {
  const existing = readStoreFile<MarketplaceManifest>(marketplaceManifest(), (v) => isRecord(v) && Array.isArray(v.plugins));
  return existing ?? {
    name: YOUCODED_MARKETPLACE_ID,
    owner: { name: 'YouCoded', url: 'https://github.com/itsdestin/youcoded' },
    plugins: [],
  };
}

function upsertPluginInManifest(entry: MarketplacePluginEntry): void {
  const manifest = readMarketplaceManifest();
  const idx = manifest.plugins.findIndex(p => p.name === entry.name);
  if (idx >= 0) manifest.plugins[idx] = entry;
  else manifest.plugins.push(entry);
  writeJson(marketplaceManifest(), manifest);
}

function removePluginFromManifest(id: string): void {
  const manifest = readMarketplaceManifest();
  const next = manifest.plugins.filter(p => p.name !== id);
  if (next.length === manifest.plugins.length) return;
  manifest.plugins = next;
  writeJson(marketplaceManifest(), manifest);
}

// --- installed_plugins.json ---

interface InstalledEntry {
  scope: 'user' | 'project' | 'local' | 'managed';
  projectPath?: string;
  installPath: string;
  version?: string;
  installedAt?: string;
  lastUpdated?: string;
  gitCommitSha?: string;
}

interface InstalledPluginsFile {
  version: 2;
  plugins: Record<string, InstalledEntry[]>;
}

// Claude Code owns this file: a version we do not know is never rewritten, only refused.
function readInstalledPlugins(): InstalledPluginsFile {
  const existing = readStoreFile(INSTALLED_PLUGINS, (v) =>
    isRecord(v) && (v.version !== 2 || isRecord(v.plugins)));
  if (!existing || Object.keys(existing).length === 0) return { version: 2, plugins: {} };
  if (existing.version !== 2) {
    throw new Error('Claude Code’s list of installed plugins is in a format this version of YouCoded does not know, so it was left unchanged.');
  }
  return existing;
}

function writeInstalledPlugin(id: string, installPath: string, version: string): void {
  const db = readInstalledPlugins();
  const now = new Date().toISOString();
  const key = pluginKey(id);
  db.plugins[key] = [{
    scope: 'user',
    installPath,
    version,
    installedAt: now,
    lastUpdated: now,
  }];
  writeJson(INSTALLED_PLUGINS, db);
}

function removeInstalledPlugin(id: string): void {
  const db = readInstalledPlugins();
  const key = pluginKey(id);
  if (!db.plugins[key]) return;
  delete db.plugins[key];
  writeJson(INSTALLED_PLUGINS, db);
}

// --- settings.json enabledPlugins ---
//
// settings.json is read and written ONLY by claude-settings.ts (lock, atomic write, corrupt-file backup).

async function enablePluginInSettings(id: string, keep = false): Promise<void> {
  const key = pluginKey(id);
  await mutateSettings((settings) => {
    if (!settings.enabledPlugins || typeof settings.enabledPlugins !== 'object') {
      settings.enabledPlugins = {};
    }
    const enabled = settings.enabledPlugins as Record<string, unknown>;
    if (!(keep && enabled[key] === false)) enabled[key] = true;
  });
}

async function disablePluginInSettings(id: string): Promise<void> {
  const key = pluginKey(id);
  await mutateSettings((settings) => {
    const enabled = settings.enabledPlugins;
    if (enabled && typeof enabled === 'object') delete (enabled as Record<string, unknown>)[key];
  });
}

// --- Move to the app's own folder ---

/** Launch: move plugins into the app's folder (plugin-home.ts) and point Claude Code at it. Every step
 *  can be repeated, so a kill part-way finishes next launch. */
export function moveToAppHome(): void {
  // WHY: ~/.claude is shared with the live app; a run-dev.sh copy must never move the real install.
  if (process.env.YOUCODED_PROFILE && process.env.YOUCODED_BUNDLED_UPGRADE !== '1') return;
  const before = readInstalledPlugins(); // a list we may not rewrite stops the move before anything changes
  const alreadyMoved = hasMoved();
  const { moved, complete } = movePlugins();
  if (!alreadyMoved && !complete) return; // stay on the old address and try again next launch
  if (alreadyMoved) {
    // WHY skipped when the records cannot be read: an unreadable list must not look like "removed".
    const records = readStoreFile<{ packages?: Record<string, unknown> }>(path.join(CLAUDE_DIR, 'youcoded-skills.json'));
    if (records?.packages) {
      setAsideRemoved(new Set([
        ...Object.keys(records.packages),
        ...Object.keys(before.plugins).filter((k) => k.endsWith(`@${YOUCODED_MARKETPLACE_ID}`)).map((k) => k.slice(0, k.lastIndexOf('@'))),
      ]));
    }
  }

  // The list of plugins travels with them. Written before the move is recorded, so a kill cannot lose it.
  const newList = path.join(marketplaceHome(), '.claude-plugin', 'marketplace.json');
  const readList = (file: string) => readStoreFile<MarketplaceManifest>(file, (v) => isRecord(v) && Array.isArray(v.plugins));
  const old = readList(path.join(legacyMarketplaceRoot(), '.claude-plugin', 'marketplace.json'));
  const manifest = readList(newList) ?? { name: YOUCODED_MARKETPLACE_ID, owner: { name: 'YouCoded', url: 'https://github.com/itsdestin/youcoded' }, plugins: [] };
  const missing = (old?.plugins ?? []).filter((entry) => !manifest.plugins.some((p) => p.name === entry.name)
    && fs.existsSync(path.join(marketplaceHome(), 'plugins', entry.name)));
  if (missing.length > 0 || !fs.existsSync(newList)) {
    manifest.plugins.push(...missing);
    fs.mkdirSync(path.dirname(newList), { recursive: true });
    writeJson(newList, manifest);
  }
  markMoved();
  ensureMarketplaceRegistered();
  const db = readInstalledPlugins();
  let changed = false;
  for (const [key, entries] of Object.entries(db.plugins)) {
    if (!key.endsWith(`@${YOUCODED_MARKETPLACE_ID}`)) continue;
    const dir = pluginInstallDir(key.slice(0, key.lastIndexOf('@')));
    for (const entry of entries) {
      if (entry.installPath !== dir && fs.existsSync(dir)) { entry.installPath = dir; changed = true; }
    }
  }
  if (changed) writeJson(INSTALLED_PLUGINS, db);
  for (const entry of fs.readdirSync(pluginsRoot(), { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) linkOldAddress(entry.name);
  }
  if (moved.length > 0) notifyRegistryChanged();
}

// --- Public API ---

export interface RegisterInstallInput {
  id: string;
  installPath: string;
  version?: string;
  description?: string;
  author?: string;
  category?: string;
  // An update must not switch back on a plugin the person switched off in Claude Code.
  keepEnabledState?: boolean;
}

// Listeners live here because integration-installer and plugin-blocklist write the registries without
// going through skill-provider (Antigravity's skills sync listens).
const registryListeners = new Set<() => void>();
export function onPluginRegistryChanged(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => { registryListeners.delete(listener); };
}
function notifyRegistryChanged(): void {
  for (const l of registryListeners) { try { l(); } catch { /* benign: a listener must never break an install */ } }
}

/**
 * Wires a YouCoded-installed plugin into all four Claude Code registries
 * so /reload-plugins (and session start) loads it as a first-class plugin.
 */
export async function registerPluginInstall(input: RegisterInstallInput): Promise<void> {
  const { id, installPath, version, description, author, category } = input;
  readInstalledPlugins(); // refuse before any of the four registries is touched
  ensureMarketplaceRegistered();
  upsertPluginInManifest({
    name: id,
    // Relative to the marketplace root: CC loads `<installLocation>/<source>`.
    source: `./plugins/${id}`,
    description,
    version,
    category,
    author: author ? { name: author } : undefined,
    strict: true,
  });
  writeInstalledPlugin(id, installPath, version || '1.0.0');
  await enablePluginInSettings(id, input.keepEnabledState);
  linkOldAddress(id);
  notifyRegistryChanged();
}

/**
 * Removes the plugin from all four registries. Does NOT delete the plugin
 * directory — that's the caller's job (plugin-installer.ts).
 */
export async function unregisterPluginInstall(id: string): Promise<void> {
  // Turning a plugin off must not stop at a list we may not rewrite: settings still disables it.
  for (const remove of [removePluginFromManifest, removeInstalledPlugin]) {
    try { remove(id); }
    catch (e) { log('ERROR', 'claude-code-registry', 'a plugin list was left unchanged', { id, error: String(e) }); }
  }
  await disablePluginInSettings(id);
  notifyRegistryChanged();
}

