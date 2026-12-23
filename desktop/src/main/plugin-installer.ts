import { canRunPrograms } from './headless/host-bridge';
import { gitFromSnapshots } from './git-snapshot';
import { STALLED_DOWNLOAD } from './fetch-idle';
import { offlineOr } from './network-check';
import { GIT_MISSING_MESSAGE } from './git-on-demand';
import { gitWouldOpenInstallWindow } from './git/mac-git-stub';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import {
  pluginInstallDir,
  registerPluginInstall,
  unregisterPluginInstall,
} from './claude-code-registry';
import { isBundledPlugin } from '../shared/bundled-plugins';
import { getBundledPin, PIN_MARKER_FILE } from './bundled-plugin-sync';
import { folderHash, keepCopy } from './plugin-files';
import { keepOnlyParts } from './plugin-parts';
import { legacyMarketplaceRoot, pluginsRoot } from './plugin-home';

/**
 * Installs Claude Code plugins under the app's marketplace folder (plugin-home.ts). Claude Code v2.1+ does
 * not scan the filesystem: a plugin must also be in all four registries (claude-code-registry.ts).
 */

const CACHE_DIR = path.join(os.homedir(), '.claude', 'youcoded-marketplace-cache');
const MARKETPLACE_REPO = 'https://github.com/anthropics/claude-plugins-official.git';
// Large repos can take well over 2 minutes on a slow connection.
const GIT_TIMEOUT = 5 * 60 * 1000;
const marketplaceBranch = process.env.YOUCODED_MARKETPLACE_BRANCH || 'master';

// Only safe characters in plugin ids: they become folder names.
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Validate that a resolved path stays within an expected base directory. */
function isContainedIn(child: string, parent: string): boolean {
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  return resolvedChild.startsWith(resolvedParent + path.sep) || resolvedChild === resolvedParent;
}

/** isContainedIn compares path text only; this resolves links first (and macOS /var vs /private/var). */
async function isRealPathContainedIn(child: string, parent: string): Promise<boolean> {
  try {
    return isContainedIn(await fs.promises.realpath(child), await fs.promises.realpath(parent));
  } catch { // benign: a path that cannot be resolved is treated as not contained (refused)
    return false;
  }
}

/** YouCoded's entries live in wecoded-marketplace; others in Anthropic's collection. */
function getMarketplaceRepo(sourceMarketplace?: string): string {
  if (sourceMarketplace === 'youcoded') {
    return 'https://github.com/itsdestin/wecoded-marketplace.git';
  }
  return MARKETPLACE_REPO;
}

/** Exempt from per-install pinning; built-ins pin via bundled-plugin-pins. */
function isOwnMarketplace(sourceMarketplace?: string): boolean {
  return sourceMarketplace === 'youcoded';
}

function getCacheRepoName(sourceMarketplace?: string): string {
  if (sourceMarketplace === 'youcoded') {
    return 'wecoded-marketplace';
  }
  return 'claude-plugins-official';
}

// The one builder of this path; the launch reconciler uses it too.
export function marketplaceCacheDir(sourceMarketplace: string | undefined, sourceRef: string): string {
  return path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace), sourceRef);
}

import type { InstallResult } from '../shared/skills-types';
export type { InstallResult };

interface MarketplaceEntry {
  // Install only these parts (plugin-parts.ts): trimmed before anything is registered or run.
  parts?: string[];
  id: string;
  sourceType: string;
  sourceRef: string;
  sourceSubdir?: string;
  sourceMarketplace?: string;
  // The upstream commit the catalog scanned. Absent for our own repo and for entries with no catalog block.
  sourceCommit?: string;
  description?: string;
  author?: string;
  // A newer version here refreshes the cache early (installFromLocal).
  version?: string;
  // Shell command run after install, for trusted owners only.
  postInstall?: string;
  // Soft recommendations, shown in the marketplace.
  recommends?: string[];
}

// postInstall runs arbitrary shell, so judge the URL the code was fetched from, parsed, with an exact owner
// match. Never trust `sourceMarketplace`: it is fetched JSON.
const TRUSTED_POSTINSTALL_ORGS = ['itsdestin', 'destinationunknown'];

export function isPostInstallTrusted(entry: MarketplaceEntry): boolean {
  if (!entry.postInstall || !entry.sourceRef) return false;
  let u: URL;
  try { u = new URL(entry.sourceRef); } catch { return false; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return false;
  if (u.username || u.password || u.port) return false;
  const owner = u.pathname.split('/').filter(Boolean)[0]?.toLowerCase();
  return !!owner && TRUSTED_POSTINSTALL_ORGS.includes(owner);
}

function runShell(command: string, cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile('bash', ['-c', command], {
      cwd,
      timeout: GIT_TIMEOUT,
      maxBuffer: 10 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, output: `${stderr}\n${stdout}`.trim() });
      } else {
        resolve({ ok: true, output: stdout.trim() });
      }
    });
  });
}

const installsInProgress = new Set<string>();

async function runGit(...args: string[]): Promise<{ ok: boolean; output: string }> {
  // An iPhone cannot start git; git-snapshot.ts answers the same command lines from GitHub archives.
  if (!canRunPrograms()) return gitFromSnapshots(args);
  if (await gitWouldOpenInstallWindow()) return { ok: false, output: GIT_MISSING_MESSAGE };
  return new Promise((resolve) => {
    execFile('git', args, { timeout: GIT_TIMEOUT, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        // When git never ran, both streams are empty: show the OS error instead.
        const printed = `${stderr}\n${stdout}`.trim();
        // Setup can be finished without Git, so say that rather than "spawn git ENOENT".
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        resolve({ ok: false, output: printed || (missing ? GIT_MISSING_MESSAGE : err.message) });
      } else {
        resolve({ ok: true, output: stdout.trim() });
      }
    });
  });
}

/** Never follows a link out of the plugin (fs.copyFileSync would). Inside links: files are copied, folders
 *  skipped (cycles). */
export function copyDirSync(src: string, dest: string, rootReal?: string): void {
  const root = rootReal ?? fs.realpathSync(src);
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      let real: string;
      try { real = fs.realpathSync(srcPath); } catch { continue; } // dangling
      if (!isContainedIn(real, root)) {
        console.warn(`[plugin-installer] skipped symlink pointing outside the plugin: ${entry.name}`);
        continue;
      }
      if (fs.statSync(real).isFile()) fs.copyFileSync(real, destPath);
      continue;
    }
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath, root);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/** The same for `url` plugins, cloned straight into place. .git is left alone. */
export function removeEscapingSymlinks(dir: string): number {
  let removed = 0;
  let root: string;
  try { root = fs.realpathSync(dir); } catch { return 0; }
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const p = path.join(d, entry.name);
      if (entry.isSymbolicLink()) {
        let inside = false;
        try { inside = isContainedIn(fs.realpathSync(p), root); } catch { /* dangling */ }
        if (!inside) { try { fs.rmSync(p, { force: true }); removed++; } catch { /* best effort */ } }
      } else if (entry.isDirectory()) {
        walk(p);
      }
    }
  };
  walk(dir);
  return removed;
}

/** Third-party code installs only at the commit the catalog scanned; with none (catalog unreachable), refuse.
 *  Our own marketplace is exempt. */
const UNVERIFIABLE_PLUGIN_ERROR = "Can't verify this plugin right now, try again later.";
function needsPinButHasNone(entry: MarketplaceEntry): boolean {
  // `local` entries from someone else's marketplace repo are third-party code too.
  if (entry.sourceType === 'local') {
    if (isBundledPlugin(entry.id) || isOwnMarketplace(entry.sourceMarketplace)) return false;
    return !entry.sourceCommit;
  }
  if (entry.sourceType !== 'url' && entry.sourceType !== 'git-subdir') return false;
  if (entry.sourceMarketplace === 'youcoded') return false;
  return !entry.sourceCommit;
}

/** Installed via Claude Code's /plugin install? Its registry is ~/.claude/plugins/installed_plugins.json;
 * `@youcoded` keys are ours. */
function hasConflict(id: string): boolean {
  try {
    const installedPath = path.join(os.homedir(), '.claude', 'plugins', 'installed_plugins.json');
    if (!fs.existsSync(installedPath)) return false;
    const data = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    const plugins = data.plugins || {};
    return Object.keys(plugins).some(key =>
      key.startsWith(`${id}@`) && !key.endsWith('@youcoded')
    );
  } catch {
    return false;
  }
}

function ensurePluginJson(id: string, entry: MarketplaceEntry, targetDir = path.join(pluginsRoot(), id)): void {
  const dotDir = path.join(targetDir, '.claude-plugin');
  const dotJson = path.join(dotDir, 'plugin.json');
  if (fs.existsSync(dotJson)) return;

  const rootJson = path.join(targetDir, 'plugin.json');
  if (fs.existsSync(rootJson)) return;

  fs.mkdirSync(dotDir, { recursive: true });
  const meta: Record<string, any> = {
    name: id,
    description: entry.description || '',
  };
  if (entry.author) meta.author = { name: entry.author };
  fs.writeFileSync(dotJson, JSON.stringify(meta, null, 2));
}

// How often the cached marketplace clone is pulled, so local-source plugins see updates.
const CACHE_REFRESH_MS = 60 * 60 * 1000; // 1 hour

function getCacheTimestamp(cacheRepo: string): number {
  try {
    const stampFile = path.join(cacheRepo, '.youcoded-last-pull');
    if (!fs.existsSync(stampFile)) return 0;
    return parseInt(fs.readFileSync(stampFile, 'utf8'), 10) || 0;
  } catch { return 0; }
}

function setCacheTimestamp(cacheRepo: string): void {
  try {
    fs.writeFileSync(path.join(cacheRepo, '.youcoded-last-pull'), String(Date.now()));
  } catch { /* non-fatal — just means we'll retry next install */ }
}

export function readPluginVersion(dir: string): string | null {
  const candidates = [
    path.join(dir, 'plugin.json'),
    path.join(dir, '.claude-plugin', 'plugin.json'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
      if (typeof v === 'string') return v;
    } catch { /* corrupt manifest — treat as missing */ }
  }
  return null;
}
const readCachedPluginVersion = readPluginVersion;

/** Puts exactly `commit`'s copy of `sourceRef` in the cache, verified before any file is used. A commit
 *  already on disk needs no network. */
export async function materializePinnedSource(cacheRepo: string, commit: string, sourceRef: string, sourceMarketplace = 'youcoded'): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!/^[0-9a-f]{40}$/.test(commit)) return { ok: false, error: 'This plugin’s listing names a version that can’t be read, so it was not installed.' };
  const sourceDir = path.join(cacheRepo, sourceRef);
  if (!isContainedIn(sourceDir, cacheRepo) || path.resolve(sourceDir) === path.resolve(cacheRepo)) {
    return { ok: false, error: 'This plugin points to files outside its own folder, so it was blocked.' };
  }
  const cacheExists = await fs.promises.access(cacheRepo).then(() => true, () => false);
  if (!cacheExists) {
    await fs.promises.mkdir(CACHE_DIR, { recursive: true });
    // Someone else's repo is cloned at its own default branch; the pin below decides either way.
    const cloned = isOwnMarketplace(sourceMarketplace)
      ? await runGit('clone', '--depth', '1', '--branch', marketplaceBranch, getMarketplaceRepo(sourceMarketplace), cacheRepo)
      : await runGit('clone', '--depth', '1', getMarketplaceRepo(sourceMarketplace), cacheRepo);
    if (!cloned.ok) return { ok: false, error: `could not download the plugin version this app needs: ${cloned.output.slice(0, 200)}` };
    setCacheTimestamp(cacheRepo);
  }
  const isThatCommit = async () => {
    const r = await runGit('-C', cacheRepo, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`);
    return r.ok && r.output.trim() === commit;
  };
  if (!(await isThatCommit())) {
    const fetched = await runGit('-C', cacheRepo, 'fetch', '--depth', '1', 'origin', commit);
    if (!fetched.ok) return { ok: false, error: `could not download the plugin version this app needs: ${fetched.output.slice(0, 200)}` };
    if (!(await isThatCommit())) return { ok: false, error: 'the downloaded version is not the one this app expects, so it was not used' };
  }
  // Clear first: a path checkout restores files but never deletes ones the pinned commit lacks.
  await fs.promises.rm(sourceDir, { recursive: true, force: true });
  const out = await runGit('-C', cacheRepo, 'checkout', '--force', commit, '--', sourceRef);
  if (!out.ok) return { ok: false, error: `could not read the pinned plugin files: ${out.output.slice(0, 200)}` };
  return { ok: true };
}

/** Records which pinned commit an installed built-in plugin came from (see planBundledSync). */
async function writePinMarker(dir: string, commit: string): Promise<void> {
  try { await fs.promises.writeFile(path.join(dir, PIN_MARKER_FILE), commit); } catch { /* best effort: worst case it is reinstalled once more */ }
}

/** The commit recorded by writePinMarker, or null. */
export async function readPinMarker(dir: string): Promise<string | null> {
  try { return (await fs.promises.readFile(path.join(dir, PIN_MARKER_FILE), 'utf8')).trim() || null; } catch { return null; }
}

async function installFromLocal(id: string, sourceRef: string, sourceMarketplace: string | undefined, expectedVersion: string | undefined, commit: string | undefined, targetDir: string): Promise<InstallResult> {
  // A built-in takes folder and repo from the pin, never from the fetched index.
  const pin = isBundledPlugin(id) ? getBundledPin(id) : undefined;
  if (isBundledPlugin(id) && !pin) return { status: 'failed', error: 'This version of YouCoded has no approved version of this built-in plugin.' };
  if (pin) { sourceRef = pin.sourceRef; sourceMarketplace = 'youcoded'; }
  const cacheRepo = path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace));
  const repoUrl = getMarketplaceRepo(sourceMarketplace);
  // Someone else's marketplace repo: the scanned commit, never its branch head.
  const thirdPartyPin = !pin && !isOwnMarketplace(sourceMarketplace);
  if (thirdPartyPin) {
    if (!commit) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };
    const m = await materializePinnedSource(cacheRepo, commit, sourceRef, sourceMarketplace);
    if (!m.ok) return { status: 'failed', error: m.error };
    return copyLocalSource(targetDir, cacheRepo, sourceRef, commit);
  }

  // Refresh after an hour, or at once when the index lists a different version. A failed pull uses the cached
  // copy and leaves the timestamp so the next install retries.
  let shouldRefresh = false;
  if (!fs.existsSync(cacheRepo)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const { ok, output } = await runGit('clone', '--depth', '1', '--branch', marketplaceBranch, repoUrl, cacheRepo);
    if (!ok) return { status: 'failed', error: `Couldn’t download the marketplace: ${output.slice(0, 200)}` };
    setCacheTimestamp(cacheRepo);
  } else if (!pin) {
    shouldRefresh = Date.now() - getCacheTimestamp(cacheRepo) > CACHE_REFRESH_MS;
    if (!shouldRefresh && expectedVersion) {
      const cachedVersion = readCachedPluginVersion(path.join(cacheRepo, sourceRef));
      // A manifest with no version must not refresh every time.
      if (cachedVersion && cachedVersion !== expectedVersion) shouldRefresh = true;
    }
  }

  if (shouldRefresh) {
    const fetchResult = await runGit('-C', cacheRepo, 'fetch', 'origin');
    if (fetchResult.ok) {
      const resetResult = await runGit('-C', cacheRepo, 'reset', '--hard', `origin/${marketplaceBranch}`);
      if (resetResult.ok) setCacheTimestamp(cacheRepo);
    }
  }

  if (pin) {
    const m = await materializePinnedSource(cacheRepo, pin.commit, pin.sourceRef);
    if (!m.ok) return { status: 'failed', error: m.error };
  }
  const copied = await copyLocalSource(targetDir, cacheRepo, sourceRef);
  if (copied.status === 'installed' && pin) await writePinMarker(targetDir, pin.commit);
  return copied;
}

/** Copy one plugin folder out of a marketplace cache clone into the plugins dir. `commit`, when
 * given, is reported back so the marketplace's Update check can compare it with the catalog's. */
async function copyLocalSource(targetDir: string, cacheRepo: string, sourceRef: string, commit?: string): Promise<InstallResult> {
  const sourceDir = path.join(cacheRepo, sourceRef);
  // sourceRef must not leave the cache, by path or by link.
  if (!isContainedIn(sourceDir, cacheRepo)) {
    return { status: 'failed', error: 'This plugin points to files outside its own folder, so it was blocked.' };
  }
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    return { status: 'failed', error: `The plugin’s files were not found in the downloaded marketplace: ${sourceRef}` };
  }
  if (!(await isRealPathContainedIn(sourceDir, cacheRepo))) {
    return { status: 'failed', error: 'This plugin points to files outside its own folder, so it was blocked.' };
  }

  if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
  copyDirSync(sourceDir, targetDir);
  return commit ? { status: 'installed', commit } : { status: 'installed' };
}

/** Refreshes the cache without installing, for the launch reconciler. Gated to CACHE_REFRESH_MS because that
 *  runs on every launch. */
export async function refreshLocalMarketplaceCache(sourceMarketplace?: string, opts: { force?: boolean } = {}): Promise<{ ok: boolean; refreshed: boolean; error?: string }> {
  const cacheRepo = path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace));
  const repoUrl = getMarketplaceRepo(sourceMarketplace);
  if (!fs.existsSync(cacheRepo)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const { ok, output } = await runGit('clone', '--depth', '1', '--branch', marketplaceBranch, repoUrl, cacheRepo);
    if (!ok) return { ok: false, refreshed: false, error: `clone failed: ${output.slice(0, 200)}` };
    setCacheTimestamp(cacheRepo);
    return { ok: true, refreshed: true };
  }
  if (!opts.force && Date.now() - getCacheTimestamp(cacheRepo) < CACHE_REFRESH_MS) return { ok: true, refreshed: false };
  const f = await runGit('-C', cacheRepo, 'fetch', 'origin');
  if (!f.ok) return { ok: false, refreshed: false, error: `fetch failed: ${f.output.slice(0, 200)}` };
  const r = await runGit('-C', cacheRepo, 'reset', '--hard', `origin/${marketplaceBranch}`);
  if (!r.ok) return { ok: false, refreshed: false, error: `reset failed: ${r.output.slice(0, 200)}` };
  setCacheTimestamp(cacheRepo);
  return { ok: true, refreshed: true };
}

const stagingDir = (id: string) => path.join(pluginsRoot(), `.upgrade-${id}-${process.pid}`);
// Unique each time: a leftover old folder may hold someone's edits and is never written over.
const retiredDir = (id: string) => path.join(pluginsRoot(), `.old-${id}~${Date.now()}-${process.pid}`);

/** The one way an installed plugin is replaced, for every source. `installedHash` is the fingerprint
 *  recorded at install: a folder that no longer matches it was changed here and is kept, not deleted. */
async function swapIn(id: string, staging: string, installedHash?: string): Promise<InstallResult> {
  const targetDir = path.join(pluginsRoot(), id);
  const retired = retiredDir(id);
  try {
    // Sync on purpose: nothing else may run while neither folder is in place.
    if (fs.existsSync(targetDir)) fs.renameSync(targetDir, retired);
    fs.renameSync(staging, targetDir);
  } catch (err: unknown) {
    // Put the old tree back: the plugin must never be left missing.
    if (!fs.existsSync(targetDir) && fs.existsSync(retired)) {
      try { fs.renameSync(retired, targetDir); } catch { /* the launch recovery retries this */ }
    }
    await fs.promises.rm(staging, { recursive: true, force: true });
    return { status: 'failed', error: `upgrade swap failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  // The new version is live: nothing below may report the update as failed.
  let keptCopy: string | undefined;
  try {
    if (fs.existsSync(retired)) {
      // With no recorded fingerprint we cannot know it is untouched, so it is kept too.
      if (!installedHash || (await folderHash(retired)) !== installedHash) keptCopy = await keepCopy(retired, id);
      else await fs.promises.rm(retired, { recursive: true, force: true });
    }
  } catch { /* benign: harmless leftover, cleared before the next swap or at startup */ }
  return keptCopy ? { status: 'installed', keptCopy } : { status: 'installed' };
}

const NO_PART = 'That part cannot be installed on its own. Install the whole plugin instead.';
/** Trims a staged copy to the wanted parts, before it can go live. */
function trimStaging(staging: string, parts: string[] | undefined): InstallResult | null {
  let ok = false;
  try { ok = !parts || keepOnlyParts(staging, parts); } catch { /* benign: an unreadable manifest is refused below */ }
  if (ok) return null;
  fs.rmSync(staging, { recursive: true, force: true });
  return { status: 'failed', error: NO_PART };
}

/** Update a `url` or `git-subdir` plugin (installPlugin would just answer already_installed). Clone and pin in
 *  STAGING, then swap, so a failed update leaves the working install untouched. */
export function upgradePluginFromGit(entry: MarketplaceEntry, installedHash?: string): Promise<InstallResult> {
  return oneAtATime(entry.id, () => upgradeFromGit(entry, installedHash));
}

/** Two runs for one plugin would share a staging folder and could swap in a half-fetched copy. */
async function oneAtATime(id: string, run: () => Promise<InstallResult>): Promise<InstallResult> {
  if (installsInProgress.has(id)) return { status: 'installing' };
  installsInProgress.add(id);
  try {
    const result = await run();
    return result.status === 'failed' ? { ...result, error: await offlineOr(result.error) } : result;
  } finally { installsInProgress.delete(id); }
}

async function upgradeFromGit(entry: MarketplaceEntry, installedHash?: string): Promise<InstallResult> {
  const { id, sourceType, sourceRef } = entry;
  if (!SAFE_ID_RE.test(id)) return { status: 'failed', error: 'Invalid plugin id' };
  if (sourceType !== 'url' && sourceType !== 'git-subdir') {
    return { status: 'failed', error: `upgradePluginFromGit does not handle source type "${sourceType}"` };
  }
  if (needsPinButHasNone(entry)) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };
  fs.mkdirSync(pluginsRoot(), { recursive: true });
  const staging = stagingDir(id);
  await fs.promises.rm(staging, { recursive: true, force: true });

  const fetched = sourceType === 'url'
    ? await installFromUrl(id, sourceRef, entry.sourceCommit, staging)
    : await installFromGitSubdir(id, sourceRef, entry.sourceSubdir || '', entry.sourceCommit, staging);

  if (fetched.status !== 'installed') {
    await fs.promises.rm(staging, { recursive: true, force: true });
    return fetched;
  }
  ensurePluginJson(id, entry, staging);
  const refused = trimStaging(staging, entry.parts);
  if (refused) return refused;
  const swapped = await swapIn(id, staging, installedHash);
  if (swapped.status !== 'installed') return swapped;
  // WHY: without this Claude Code's own list keeps the version from the first install.
  try {
    await registerPluginInstall({ id, installPath: path.join(pluginsRoot(), id), version: readPluginVersion(path.join(pluginsRoot(), id)) ?? '1.0.0', description: entry.description, author: entry.author, keepEnabledState: true });
  } catch (err: any) {
    return { status: 'failed', error: `Registry write failed: ${err?.message || String(err)}` };
  }
  return { ...swapped, commit: fetched.commit };
}

/** Stages the new copy before touching the live install, which is restored if the swap throws. */
export function upgradePluginFromLocal(id: string, sourceRef: string, sourceMarketplace?: string, commit?: string, installedHash?: string, parts?: string[]): Promise<InstallResult> {
  return oneAtATime(id, () => upgradeFromLocal(id, sourceRef, sourceMarketplace, commit, installedHash, parts));
}

async function upgradeFromLocal(id: string, sourceRef: string, sourceMarketplace?: string, commit?: string, installedHash?: string, parts?: string[]): Promise<InstallResult> {
  if (!SAFE_ID_RE.test(id)) return { status: 'failed', error: 'Invalid plugin id' };
  // Built-ins only ever move to the commit this app was built with.
  const pin = isBundledPlugin(id) ? getBundledPin(id) : undefined;
  if (isBundledPlugin(id) && !pin) return { status: 'failed', error: 'This version of YouCoded has no approved version of this built-in plugin.' };
  if (pin) { sourceRef = pin.sourceRef; sourceMarketplace = 'youcoded'; }
  const cacheRepo = path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace));
  // Third-party: the scanned commit or no update.
  const thirdPartyPin = !pin && !isOwnMarketplace(sourceMarketplace);
  if (thirdPartyPin && !commit) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };
  const pinned = pin ? { commit: pin.commit, sourceRef: pin.sourceRef, from: 'youcoded' }
    : thirdPartyPin ? { commit: commit!, sourceRef, from: sourceMarketplace } : null;
  if (pinned) {
    const m = await materializePinnedSource(cacheRepo, pinned.commit, pinned.sourceRef, pinned.from);
    if (!m.ok) return { status: 'failed', error: m.error };
  } else if (!fs.existsSync(cacheRepo) || fs.existsSync(path.join(cacheRepo, '.git'))) {
    // WHY: our own plugins are copied out of a clone that was only pulled when something else was
    // installed, so Update "succeeded" with the old files. Fetch first, and say so if that fails.
    const fresh = await refreshLocalMarketplaceCache(sourceMarketplace, { force: true });
    if (!fresh.ok) return { status: 'failed', error: `Could not download the new version: ${fresh.error}` };
  }
  const sourceDir = path.join(cacheRepo, sourceRef);
  // sourceRef must not leave the cache, by path or by link.
  if (!isContainedIn(sourceDir, cacheRepo)) return { status: 'failed', error: 'This plugin points to files outside its own folder, so it was blocked.' };
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) return { status: 'failed', error: `The plugin’s files were not found in the downloaded marketplace: ${sourceRef}` };
  if (!(await isRealPathContainedIn(sourceDir, cacheRepo))) return { status: 'failed', error: 'This plugin points to files outside its own folder, so it was blocked.' };
  fs.mkdirSync(pluginsRoot(), { recursive: true });
  const targetDir = path.join(pluginsRoot(), id);
  const staging = stagingDir(id);
  try {
    // Never merge into a half-written staging folder.
    await fs.promises.rm(staging, { recursive: true, force: true });
    copyDirSync(sourceDir, staging);
    if (pin) await writePinMarker(staging, pin.commit);
  } catch (err: any) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    return { status: 'failed', error: `upgrade copy failed: ${err?.message || String(err)}` };
  }
  const refused = trimStaging(staging, parts);
  if (refused) return refused;
  const swapped = await swapIn(id, staging, installedHash);
  if (swapped.status !== 'installed') return swapped;
  // Register the version actually on disk.
  const version = readPluginVersion(targetDir) ?? '1.0.0';
  try {
    await registerPluginInstall({ id, installPath: targetDir, version, keepEnabledState: true });
  } catch (err: any) {
    return { status: 'failed', error: `Registry write failed: ${err?.message || String(err)}` };
  }
  // Reporting the commit clears the Update badge.
  return thirdPartyPin ? { ...swapped, commit } : swapped;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** Finishes or undoes what a kill mid-upgrade left behind. A retired copy whose replacement never
 *  arrived is the person's only one, so it goes back; a replaced one is set aside (it may hold edits);
 *  only half-downloaded copies are deleted. Matched by prefix
 *  (no plugin id can start with "."); a running process's swap is left alone. */
export async function sweepStaleUpgradeDirs(): Promise<void> {
  let children: fs.Dirent[];
  try {
    children = fs.readdirSync(pluginsRoot(), { withFileTypes: true });
  } catch {
    return; // no folder yet
  }
  for (const child of children) {
    const m = /^\.(old|upgrade|own)-(.+?)(?:~\d+)?-(\d+)$/.exec(child.name);
    if (!child.isDirectory() || !m) continue;
    const [, kind, id, pid] = m;
    if (Number(pid) !== process.pid && processAlive(Number(pid))) continue;
    const leftover = path.join(pluginsRoot(), child.name);
    try {
      if (kind !== 'old') fs.rmSync(leftover, { recursive: true, force: true });
      else if (!fs.existsSync(path.join(pluginsRoot(), id))) fs.renameSync(leftover, path.join(pluginsRoot(), id));
      else await keepCopy(leftover, id);
    } catch (err: any) {
      console.warn(`[plugin-installer] could not clean up ${child.name}: ${err?.message || String(err)}`);
    }
  }
}

// A shallow clone lands on today's HEAD; fetch the catalog's commit and detach onto it. git's output is
// returned untouched so "unknown sha" and "network down" stay distinct.
export async function pinToCommit(dir: string, commit: string): Promise<{ ok: boolean; output: string; commit?: string }> {
  const fetched = await runGit('-C', dir, 'fetch', '--depth', '1', 'origin', commit);
  if (!fetched.ok) return fetched;
  const checked = await runGit('-C', dir, 'checkout', '--detach', commit);
  if (!checked.ok) return checked;
  // The FULL sha: the Update check compares it with the catalog's.
  const head = await runGit('-C', dir, 'rev-parse', 'HEAD');
  return { ok: true, output: checked.output, commit: head.ok ? head.output.trim() : commit };
}

// A stalled download is its own sentence; the git step it happened in means nothing to the person.
function gitError(step: string, output: string): string {
  return output === STALLED_DOWNLOAD ? output : `${step}: ${output.slice(0, 200)}`;
}

async function installFromUrl(id: string, url: string, commit?: string, targetOverride?: string): Promise<InstallResult> {
  // HTTPS only: other git transports are refused.
  if (!url.startsWith('https://')) {
    return { status: 'failed', error: 'Plugins can only be downloaded from https:// web addresses.' };
  }
  // targetOverride is the upgrade's staging folder.
  const targetDir = targetOverride ?? path.join(pluginsRoot(), id);
  if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });

  const { ok, output } = await runGit('clone', '--depth', '1', url, targetDir);
  if (!ok) return { status: 'failed', error: gitError(`git clone failed`, output) };
  if (commit) {
    const pinned = await pinToCommit(targetDir, commit);
    if (!pinned.ok) return { status: 'failed', error: gitError(`could not check out the listed version ${commit}`, pinned.output) };
    removeEscapingSymlinks(targetDir);
    return { status: 'installed', commit: pinned.commit };
  }
  removeEscapingSymlinks(targetDir);
  return { status: 'installed' };
}

async function installFromGitSubdir(id: string, repoUrl: string, subdir: string, commit?: string, targetOverride?: string): Promise<InstallResult> {
  if (!subdir) return { status: 'failed', error: 'This plugin’s listing doesn’t say which folder to install.' };
  // HTTPS only.
  if (!repoUrl.startsWith('https://')) {
    return { status: 'failed', error: 'Plugins can only be downloaded from https:// web addresses.' };
  }

  const tmpDir = path.join(os.tmpdir(), `plugin-staging-${id}-${Date.now()}`);
  try {
    const cloneResult = await runGit('clone', '--depth', '1', '--filter=blob:none', '--sparse', repoUrl, tmpDir);
    if (!cloneResult.ok) return { status: 'failed', error: gitError(`git clone failed`, cloneResult.output) };

    const sparseResult = await runGit('-C', tmpDir, 'sparse-checkout', 'set', subdir);
    if (!sparseResult.ok) return { status: 'failed', error: gitError(`sparse-checkout failed`, sparseResult.output) };

    // Pin AFTER sparse-checkout is set, or the checkout pulls the whole tree.
    let pinnedCommit: string | undefined;
    if (commit) {
      const pinned = await pinToCommit(tmpDir, commit);
      if (!pinned.ok) return { status: 'failed', error: gitError(`could not check out the listed version ${commit}`, pinned.output) };
      pinnedCommit = pinned.commit;
    }

    const sourceDir = path.join(tmpDir, subdir);
    // Never copy from outside the checkout, by path or by link.
    if (!isContainedIn(sourceDir, tmpDir)) return { status: 'failed', error: 'This plugin’s listing names a folder that isn’t allowed.' };
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      return { status: 'failed', error: `Subdirectory not found after checkout: ${subdir}` };
    }
    if (!(await isRealPathContainedIn(sourceDir, tmpDir))) return { status: 'failed', error: 'This plugin’s listing names a folder that isn’t allowed.' };

    const targetDir = targetOverride ?? path.join(pluginsRoot(), id);
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    copyDirSync(sourceDir, targetDir);
    return { status: 'installed', commit: pinnedCommit };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function installPlugin(entry: MarketplaceEntry): Promise<InstallResult> {
  const { id, sourceRef } = entry;
  // A built-in is always our pinned folder, whatever the fetched index says.
  const sourceType = isBundledPlugin(id) ? 'local' : entry.sourceType;
  if (!id) return { status: 'failed', error: 'Missing plugin id' };
  if (!SAFE_ID_RE.test(id)) return { status: 'failed', error: 'Invalid plugin id' };

  // Refuse before touching anything.
  if (needsPinButHasNone(entry)) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };

  if (installsInProgress.has(id)) return { status: 'installing' };
  installsInProgress.add(id);

  // Set only once no working install is known to exist: only then may a failure delete the folder.
  // Files are built in a staging folder and moved in whole, so a kill leaves nothing half-installed.
  const staging = stagingDir(id);
  let ownedTargetDir: string | null = null;
  const discardFailedInstall = async () => {
    if (!ownedTargetDir) return;
    try { await fs.promises.rm(ownedTargetDir, { recursive: true, force: true }); } catch { /* best effort */ }
  };

  try {
    if (hasConflict(id)) return { status: 'already_installed', via: 'Claude Code' };

    // git clone fails if parent folders are missing.
    fs.mkdirSync(pluginsRoot(), { recursive: true });

    const targetDir = path.join(pluginsRoot(), id);
    const dotJson = path.join(targetDir, '.claude-plugin', 'plugin.json');
    if (fs.existsSync(targetDir) && (fs.existsSync(dotJson) || fs.existsSync(path.join(targetDir, 'plugin.json')))) {
      return { status: 'already_installed', via: 'YouCoded' };
    }
    ownedTargetDir = staging;
    await fs.promises.rm(staging, { recursive: true, force: true });

    let result: InstallResult;
    switch (sourceType) {
      case 'local':
        result = await installFromLocal(id, sourceRef, entry.sourceMarketplace, entry.version, entry.sourceCommit, staging);
        break;
      case 'url':
        result = await installFromUrl(id, sourceRef, entry.sourceCommit, staging);
        break;
      case 'git-subdir':
        result = await installFromGitSubdir(id, sourceRef, entry.sourceSubdir || '', entry.sourceCommit, staging);
        break;
      default:
        result = { status: 'failed', error: `This version of YouCoded can’t install this kind of plugin (${sourceType}).` };
    }

    // A half-written folder with a plugin.json would read as "installed" on every retry.
    if (result.status === 'failed') {
      await discardFailedInstall();
      return { ...result, error: await offlineOr(result.error) };
    }

    if (result.status === 'installed') {
      ensurePluginJson(id, entry, staging);
      const refused = trimStaging(staging, entry.parts);
      if (refused) return refused;
      // A folder with no manifest is the remains of a broken install.
      await fs.promises.rm(targetDir, { recursive: true, force: true });
      fs.renameSync(staging, targetDir);
      ownedTargetDir = targetDir;
      try {
        await registerPluginInstall({
          id,
          installPath: path.join(pluginsRoot(), id),
          // Disk first: the refreshed cache may be newer than entry.version.
          version: readPluginVersion(path.join(pluginsRoot(), id)) ?? entry.version ?? '1.0.0',
          description: entry.description,
          author: entry.author,
        });
      } catch (err: any) {
        // Unregistered files would answer "already installed" on every retry.
        await discardFailedInstall();
        return { status: 'failed', error: `Registry write failed: ${err?.message || String(err)}` };
      }
      // After registration; a failing script is logged, not fatal.
      // Not for a single part: the script sets up the whole plugin.
      if (!entry.parts && isPostInstallTrusted(entry)) {
        const { ok, output } = await runShell(entry.postInstall!, path.join(pluginsRoot(), id));
        if (!ok) {
          console.warn(`[plugin-installer] postInstall failed for ${id}: ${output.slice(0, 200)}`);
        }
      }
    }

    return result;
  } catch (err: any) {
    await discardFailedInstall();
    return { status: 'failed', error: err?.message || 'Unknown error' };
  } finally {
    installsInProgress.delete(id);
  }
}

/**
 * Only 'delete-failed' (the folder is STILL there) is a failure to tell the person; on a refused id or path
 * nothing was deleted and the caller still clears the settings entry.
 */
export type UninstallOutcome =
  | { ok: true }
  | { ok: false; reason: 'id-refused' | 'path-refused' }
  // `detail` is plain words or '', never the raw system message (it carries a path).
  | { ok: false; reason: 'delete-failed'; unregistered: boolean; detail: string };

/** '' when unknown: better no reason than a made-up one. */
function plainDeleteReason(err: unknown): string {
  switch ((err as { code?: string } | null)?.code) {
    case 'EBUSY': return 'it is in use by another program';
    case 'EPERM': case 'EACCES': return 'permission denied';
    case 'EROFS': return 'the disk is read-only';
    default: return '';
  }
}

export async function uninstallPlugin(id: string): Promise<UninstallOutcome> {
  // The id picks a folder to delete.
  if (!SAFE_ID_RE.test(id)) return { ok: false, reason: 'id-refused' };
  let unregistered = false;
  const stillThere = (p: string) => fs.promises.stat(p).then(() => true, () => false);
  const attempted: string[] = [];
  let firstErr: unknown;
  // Errors are collected: every folder tried is checked at the end.
  const tryRemove = async (dir: string) => {
    attempted.push(dir);
    try { await fs.promises.rm(dir, { recursive: true, force: true }); }
    catch (err) { if (firstErr === undefined) firstErr = err; }
  };
  try {
    // Unregister first so /reload-plugins stops loading it.
    try { await unregisterPluginInstall(id); unregistered = true; } catch {}

    const targetDir = pluginInstallDir(id);
    if (!isContainedIn(targetDir, pluginsRoot())) return { ok: false, reason: 'path-refused' };
    if (fs.existsSync(targetDir)) await tryRemove(targetDir);
    // Install locations of earlier versions.
    const legacyDirs = [
      path.join(os.homedir(), '.claude', 'plugins', id),
      path.join(os.homedir(), '.claude', 'marketplaces', 'youcoded', 'plugins', id),
    ];
    // After the move this is the same folder through the link. A real folder left there would bring it back.
    const oldHome = path.join(legacyMarketplaceRoot(), 'plugins', id);
    if (oldHome !== targetDir && fs.existsSync(oldHome)) await tryRemove(oldHome);
    for (const legacyDir of legacyDirs) {
      const parent = path.dirname(legacyDir);
      if (fs.existsSync(legacyDir) && isContainedIn(legacyDir, parent)) await tryRemove(legacyDir);
    }
    // A delete that threw only matters if the folder is still there.
    for (const dir of attempted) {
      if (await stillThere(dir)) throw firstErr ?? new Error('folder still present');
    }
    return { ok: true };
  } catch (err) {
    console.warn(`[plugin-installer] could not delete ${id}: ${err instanceof Error ? err.message : String(err)}`);   // raw (has a path): log only
    return { ok: false, reason: 'delete-failed', unregistered, detail: plainDeleteReason(err) };
  }
}

export function isPluginInstalled(id: string): boolean {
  if (!SAFE_ID_RE.test(id)) return false;
  const targetDir = pluginInstallDir(id);
  return fs.existsSync(targetDir) && (
    fs.existsSync(path.join(targetDir, '.claude-plugin', 'plugin.json')) ||
    fs.existsSync(path.join(targetDir, 'plugin.json'))
  );
}
