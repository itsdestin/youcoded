import { canRunPrograms } from './headless/host-bridge';
import { gitFromSnapshots } from './git-snapshot';
import { STALLED_DOWNLOAD } from './fetch-idle';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import {
  YOUCODED_PLUGINS_DIR,
  pluginInstallDir,
  registerPluginInstall,
  unregisterPluginInstall,
} from './claude-code-registry';
import { isBundledPlugin } from '../shared/bundled-plugins';
import { getBundledPin, PIN_MARKER_FILE } from './bundled-plugin-sync';

/**
 * Installs Claude Code plugins under our own marketplace root at
 * ~/.claude/marketplaces/youcoded/plugins/<name>/ and wires them into all
 * four Claude Code registries (settings.json, installed_plugins.json,
 * known_marketplaces.json, marketplace.json) so /reload-plugins picks them
 * up as first-class plugins.
 *
 * Prior versions of this file installed to ~/.claude/plugins/<name>/ and
 * relied on filesystem auto-discovery. Claude Code v2.1+ does NOT scan the
 * filesystem — plugins must be registered in the four files above or they
 * are invisible to the loader. See claude-code-registry.ts for details.
 *
 * Three source types:
 * - "local": copy from a cached clone of the marketplace repo
 * - "url": git clone an external repository
 * - "git-subdir": git clone + sparse checkout a subdirectory
 */

// All YouCoded-installed plugins now live under the marketplace root so
// Claude Code's non-cache plugin loader (t71) can resolve `<marketplace>/<source>`.
const PLUGINS_DIR = YOUCODED_PLUGINS_DIR;
const CACHE_DIR = path.join(os.homedir(), '.claude', 'youcoded-marketplace-cache');
const MARKETPLACE_REPO = 'https://github.com/anthropics/claude-plugins-official.git';
// 5 min — large skill repos (themes with bundled assets, plugins with vendored
// binaries) can take well over 2 min on a slow connection. The previous 2 min
// value would silently SIGTERM mid-clone and surface as a generic install
// failure with no diagnostic context.
const GIT_TIMEOUT = 5 * 60 * 1000;
// Hoisted from installFromLocal so refreshLocalMarketplaceCache (Task B2) and
// installFromLocal share ONE read of the env var instead of two call sites
// that could theoretically disagree mid-process.
const marketplaceBranch = process.env.YOUCODED_MARKETPLACE_BRANCH || 'master';

// Security: only allow safe characters in plugin IDs to prevent path traversal
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Validate that a resolved path stays within an expected base directory. */
function isContainedIn(child: string, parent: string): boolean {
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  return resolvedChild.startsWith(resolvedParent + path.sep) || resolvedChild === resolvedParent;
}

// WHY only 'youcoded': the archived legacy core plugin used to be a second
// "own marketplace" value. No live marketplace index carries it any more (only
// 'youcoded' and 'anthropic'), so the extra check was dead code.
/**
 * WHY: isContainedIn only compares path text. A folder in a downloaded repo that is itself a
 * symlink (e.g. `evil` -> ~/.ssh) passes that check, and copyDirSync then trusts the link's
 * target as its root and copies everything in it. Resolving both sides to real locations
 * first closes that hole (and keeps macOS /var vs /private/var comparisons consistent).
 */
async function isRealPathContainedIn(child: string, parent: string): Promise<boolean> {
  try {
    return isContainedIn(await fs.promises.realpath(child), await fs.promises.realpath(parent));
  } catch { // benign: a path that cannot be resolved is treated as not contained (refused)
    return false;
  }
}

/**
 * Phase 3a: Map sourceMarketplace to its git repo URL.
 * YouCoded/YouCoded local entries live in the itsdestin/wecoded-marketplace
 * repo, while Anthropic upstream entries live in anthropics/claude-plugins-official.
 */
function getMarketplaceRepo(sourceMarketplace?: string): string {
  if (sourceMarketplace === 'youcoded') {
    return 'https://github.com/itsdestin/wecoded-marketplace.git';
  }
  return MARKETPLACE_REPO;
}

/** Our own marketplace repo (exempt from per-install pinning; built-ins pin via bundled-plugin-pins). */
function isOwnMarketplace(sourceMarketplace?: string): boolean {
  return sourceMarketplace === 'youcoded';
}

function getCacheRepoName(sourceMarketplace?: string): string {
  if (sourceMarketplace === 'youcoded') {
    return 'wecoded-marketplace';
  }
  return 'claude-plugins-official';
}

// Task B3 review fix (Finding 2): the launch-time reconciler in skill-provider.ts
// was hand-building this same path with 'wecoded-marketplace' hardcoded, which
// silently disagreed with getCacheRepoName() the moment a bundled entry ever
// carried a different sourceMarketplace. Exporting the single source of truth
// both installFromLocal/upgradePluginFromLocal and the reconciler now share.
export function marketplaceCacheDir(sourceMarketplace: string | undefined, sourceRef: string): string {
  return path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace), sourceRef);
}

// WHY (2026-09-30 one-core R3-3): the shape lives in shared/skills-types.ts so the skills:install
// channel row can name it; re-exported here so every existing import keeps working.
import type { InstallResult } from '../shared/skills-types';
export type { InstallResult };

interface MarketplaceEntry {
  id: string;
  sourceType: string;
  sourceRef: string;
  sourceSubdir?: string;
  sourceMarketplace?: string;
  // Marketplace overhaul: the exact upstream commit the catalog listed — the
  // files that were actually scanned. Absent for local (our own repo) sources
  // and for any entry with no catalog block, which keeps installing latest.
  sourceCommit?: string;
  description?: string;
  author?: string;
  // Used to detect when a cached local-source package has drifted from the
  // marketplace index (see installFromLocal). Optional — missing version
  // falls through to pure time-based cache refresh.
  version?: string;
  // Decomposition v3: shell command run after install. Only executed when
  // sourceRef URL points to a trusted GitHub org — see installPlugin().
  postInstall?: string;
  // Decomposition v3: soft recommendations (surfaced in marketplace UI, not
  // enforced). `provides` / `optionalIntegrations` are read from the installed
  // plugin.json by the integration reconciler, not from the marketplace entry.
  recommends?: string[];
}

// Decomposition v3 §9.5: postInstall scripts run arbitrary shell — restrict
// to entries whose sourceRef URL points to a trusted GitHub org. Do NOT trust
// `sourceMarketplace` alone; it comes from fetchable JSON and can be spoofed
// if the registry is compromised. This is an allowlist on the canonical
// repo URL the code was actually fetched from.
// WHY exact owner match (2026-10 security audit SC-6): the old check was
// `sourceRef.includes('github.com/itsdestin/')`, which also passes
// `https://evil.example/github.com/itsdestin/x.git` or a query string that merely
// contains the text. We now parse the URL and require https, host github.com
// and the first path segment to equal a trusted owner exactly.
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

function runGit(...args: string[]): Promise<{ ok: boolean; output: string }> {
  // WHY (2026-11-25, iPhone app): an iPhone cannot start git (or any program). The same command lines are answered
  // there from GitHub's commit archives (git-snapshot.ts), so every install path below stays one path.
  if (!canRunPrograms()) return gitFromSnapshots(args);
  return new Promise((resolve) => {
    execFile('git', args, { timeout: GIT_TIMEOUT, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        // WHY: when git itself never ran (e.g. not installed), stderr/stdout
        // are both empty and `printed` collapses to '' — the caller's message
        // becomes "fetch failed: " with nothing after it. Fall back to the OS
        // error (err.message, e.g. "spawn git ENOENT") so the user sees why.
        const printed = `${stderr}\n${stdout}`.trim();
        resolve({ ok: false, output: printed || err.message });
      } else {
        resolve({ ok: true, output: stdout.trim() });
      }
    });
  });
}

/**
 * WHY (2026-10 security audit SC-10): a cloned plugin repo can contain symlinks
 * such as `notes.txt -> ~/.ssh/id_rsa`. fs.copyFileSync FOLLOWS symlinks, so the
 * private file's contents would be copied into the plugin folder where the
 * model can read them. We never follow a link out of the plugin: links whose
 * real target is outside the source root are skipped; links to a file inside
 * the root are copied as plain files; links to folders are skipped (cycles).
 */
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

/**
 * Same protection for `url` plugins, which are cloned straight into place (so
 * copyDirSync never runs): delete any symlink whose real target is outside the
 * plugin folder. The .git folder is left alone.
 */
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

/**
 * WHY (2026-10 security audit SC-4): a third-party git plugin must be installed
 * at the exact commit the catalog scanned. The fallback index.json has no
 * commit, so with the catalog server unreachable we would install whatever the
 * upstream repo's HEAD is right now. Refuse instead. YouCoded's own marketplace
 * entries (sourceMarketplace "youcoded") are exempt; they are our own repos.
 */
const UNVERIFIABLE_PLUGIN_ERROR = "Can't verify this plugin right now, try again later.";
function needsPinButHasNone(entry: MarketplaceEntry): boolean {
  // WHY (security apparatus, 2026-11): `local` entries from someone else's marketplace repo (the
  // official Anthropic collection) are third-party code too. They used to install from that
  // repo's branch head, not the scanned commit, so they need a commit like any git plugin.
  if (entry.sourceType === 'local') {
    if (isBundledPlugin(entry.id) || isOwnMarketplace(entry.sourceMarketplace)) return false;
    return !entry.sourceCommit;
  }
  if (entry.sourceType !== 'url' && entry.sourceType !== 'git-subdir') return false;
  if (entry.sourceMarketplace === 'youcoded') return false;
  return !entry.sourceCommit;
}

/** Check if a plugin is already installed via Claude Code's /plugin install.
 * Claude Code's plugin cache dir (`tW()` in the CLI) is `~/.claude/plugins/`,
 * so `installed_plugins.json` lives there — not at `~/.claude/`. Skip keys
 * ending in `@youcoded` since those are ours, not a foreign conflict. */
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

/** Ensure the plugin has a .claude-plugin/plugin.json file. */
function ensurePluginJson(id: string, entry: MarketplaceEntry): void {
  const targetDir = path.join(PLUGINS_DIR, id);
  const dotDir = path.join(targetDir, '.claude-plugin');
  const dotJson = path.join(dotDir, 'plugin.json');
  if (fs.existsSync(dotJson)) return;

  const rootJson = path.join(targetDir, 'plugin.json');
  if (fs.existsSync(rootJson)) return;

  // Neither exists — create from marketplace entry
  fs.mkdirSync(dotDir, { recursive: true });
  const meta: Record<string, any> = {
    name: id,
    description: entry.description || '',
  };
  if (entry.author) meta.author = { name: entry.author };
  fs.writeFileSync(dotJson, JSON.stringify(meta, null, 2));
}

// Decomposition v3 §9.4: cache refresh rate-limit window. Local-source packages
// (encyclopedia, inbox, etc.) live in the marketplace repo as subdirs — without
// a periodic `git pull` the cached copy diverges from master and users never
// see updates. 1 hour is frequent enough for iteration, low-volume enough to
// avoid hammering GitHub.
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

// Renamed from readCachedPluginVersion + exported: Task B3's launch-time
// reconciler needs this to read the REAL installed version off disk (not
// the hardcoded '1.0.0' installPlugin used to write), and to read the
// cache's version to decide whether an upgrade is available.
export function readPluginVersion(dir: string): string | null {
  // Check both standard plugin.json layouts.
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
// Private alias so the existing call sites below compile unchanged.
const readCachedPluginVersion = readPluginVersion;

/**
 * WHY (2026-10 security audit, item 24): put exactly `commit`'s copy of `sourceRef` into the
 * marketplace cache and refuse anything else. The commit is fetched by id when this machine
 * does not already have it, then confirmed to be that very commit before a single file is
 * used. When the commit is already on disk (an earlier launch) nothing is downloaded, so a
 * launch with no internet still works. Any failure leaves the cache folder untouched.
 */
export async function materializePinnedSource(cacheRepo: string, commit: string, sourceRef: string, sourceMarketplace = 'youcoded'): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!/^[0-9a-f]{40}$/.test(commit)) return { ok: false, error: 'Invalid pinned commit' };
  const sourceDir = path.join(cacheRepo, sourceRef);
  if (!isContainedIn(sourceDir, cacheRepo) || path.resolve(sourceDir) === path.resolve(cacheRepo)) {
    return { ok: false, error: 'Invalid source ref (path traversal blocked)' };
  }
  // Cache clone missing (never created, or deleted): create it, then fetch the pin below.
  const cacheExists = await fs.promises.access(cacheRepo).then(() => true, () => false);
  if (!cacheExists) {
    await fs.promises.mkdir(CACHE_DIR, { recursive: true });
    // WHY: our repo's branch is `master` (or the test override); someone else's repo is cloned at its
    // own default branch (the Anthropic collection's is `main`). Either way the pin below decides.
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

async function installFromLocal(id: string, sourceRef: string, sourceMarketplace?: string, expectedVersion?: string, commit?: string): Promise<InstallResult> {
  // Phase 3a: source-aware repo selection — YouCoded entries clone from
  // itsdestin/wecoded-marketplace, not the Anthropic upstream repo.
  // YOUCODED_MARKETPLACE_BRANCH overrides the branch for test harnesses
  // (e.g., running the decomposition-v3 branch on a scratch machine).
  // WHY: a built-in plugin comes from the pinned commit of OUR marketplace repo only. The
  // folder and repo are taken from the pin, not from the (remotely fetched) index entry.
  const pin = isBundledPlugin(id) ? getBundledPin(id) : undefined;
  if (isBundledPlugin(id) && !pin) return { status: 'failed', error: 'This app build has no pinned version for this built-in plugin.' };
  if (pin) { sourceRef = pin.sourceRef; sourceMarketplace = 'youcoded'; }
  const cacheRepo = path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace));
  const repoUrl = getMarketplaceRepo(sourceMarketplace);
  // WHY (security apparatus, 2026-11): a plugin from someone else's marketplace repo installs the
  // exact commit the catalog scanned, never that repo's branch head. This also fixes those installs
  // outright: the old path asked the Anthropic repo for a `master` branch it does not have.
  const thirdPartyPin = !pin && !isOwnMarketplace(sourceMarketplace);
  if (thirdPartyPin) {
    if (!commit) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };
    const m = await materializePinnedSource(cacheRepo, commit, sourceRef, sourceMarketplace);
    if (!m.ok) return { status: 'failed', error: m.error };
    return copyLocalSource(id, cacheRepo, sourceRef, commit);
  }

  // Ensure marketplace repo is cloned, or refresh it if:
  //   (a) it's been >1h since the last pull (time-based refresh), OR
  //   (b) the cached copy's plugin.json version doesn't match the version
  //       declared in the marketplace index (version-based refresh).
  // (b) catches the case where a critical fix bumped a package version within
  // the 1h time window — without it, users would stay on the old copy until
  // their timer elapsed. Pull failures fall back to the cached copy
  // (offline-safe) and skip updating the timestamp so the next install retries.
  let shouldRefresh = false;
  if (!fs.existsSync(cacheRepo)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const { ok, output } = await runGit('clone', '--depth', '1', '--branch', marketplaceBranch, repoUrl, cacheRepo);
    if (!ok) return { status: 'failed', error: `Failed to clone marketplace repo: ${output.slice(0, 200)}` };
    setCacheTimestamp(cacheRepo);
  } else if (!pin) {
    shouldRefresh = Date.now() - getCacheTimestamp(cacheRepo) > CACHE_REFRESH_MS;
    if (!shouldRefresh && expectedVersion) {
      const cachedVersion = readCachedPluginVersion(path.join(cacheRepo, sourceRef));
      // Version present and mismatched → refresh. Missing version → fall back
      // to time-based refresh only (don't thrash the cache on manifests that
      // never declare a version).
      if (cachedVersion && cachedVersion !== expectedVersion) shouldRefresh = true;
    }
  }

  if (shouldRefresh) {
    const fetchResult = await runGit('-C', cacheRepo, 'fetch', 'origin');
    if (fetchResult.ok) {
      // Default branch is master per workspace convention; YOUCODED_MARKETPLACE_BRANCH
      // overrides. If a marketplace repo later standardizes on `main`, detect
      // origin/HEAD here.
      const resetResult = await runGit('-C', cacheRepo, 'reset', '--hard', `origin/${marketplaceBranch}`);
      if (resetResult.ok) setCacheTimestamp(cacheRepo);
      // Reset failure → proceed with cached copy, don't bump stamp
    }
    // Fetch failure (offline, rate-limited) → proceed with cached copy
  }

  if (pin) {
    const m = await materializePinnedSource(cacheRepo, pin.commit, pin.sourceRef);
    if (!m.ok) return { status: 'failed', error: m.error };
  }
  const copied = await copyLocalSource(id, cacheRepo, sourceRef);
  if (copied.status === 'installed' && pin) await writePinMarker(path.join(PLUGINS_DIR, id), pin.commit);
  return copied;
}

/** Copy one plugin folder out of a marketplace cache clone into the plugins dir. `commit`, when
 * given, is reported back so the marketplace's Update check can compare it with the catalog's. */
async function copyLocalSource(id: string, cacheRepo: string, sourceRef: string, commit?: string): Promise<InstallResult> {
  const sourceDir = path.join(cacheRepo, sourceRef);
  // Security: prevent sourceRef from escaping the cache directory (e.g. "../../.ssh")
  if (!isContainedIn(sourceDir, cacheRepo)) {
    return { status: 'failed', error: 'Invalid source ref (path traversal blocked)' };
  }
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    return { status: 'failed', error: `Source not found in cache: ${sourceRef}` };
  }
  // WHY: a sourceRef that is a symlink out of the clone must not be copied (SC-10).
  if (!(await isRealPathContainedIn(sourceDir, cacheRepo))) {
    return { status: 'failed', error: 'Invalid source ref (path traversal blocked)' };
  }

  const targetDir = path.join(PLUGINS_DIR, id);
  if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
  copyDirSync(sourceDir, targetDir);
  return commit ? { status: 'installed', commit } : { status: 'installed' };
}

/**
 * Task B2: refresh the marketplace cache clone on its own, independent of
 * an install. Task B3's launch-time reconciler calls this before comparing
 * versions, so a bundled plugin's upgrade can be detected without the user
 * ever re-running the install flow. Clones if the cache is missing; otherwise
 * only fetches/resets once the 1 h gate (CACHE_REFRESH_MS) has elapsed —
 * reconcile runs on EVERY launch, so without the gate that's a GitHub
 * round-trip on every app start.
 */
export async function refreshLocalMarketplaceCache(sourceMarketplace?: string): Promise<{ ok: boolean; refreshed: boolean; error?: string }> {
  const cacheRepo = path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace));
  const repoUrl = getMarketplaceRepo(sourceMarketplace);
  if (!fs.existsSync(cacheRepo)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const { ok, output } = await runGit('clone', '--depth', '1', '--branch', marketplaceBranch, repoUrl, cacheRepo);
    if (!ok) return { ok: false, refreshed: false, error: `clone failed: ${output.slice(0, 200)}` };
    setCacheTimestamp(cacheRepo);
    return { ok: true, refreshed: true };
  }
  if (Date.now() - getCacheTimestamp(cacheRepo) < CACHE_REFRESH_MS) return { ok: true, refreshed: false };
  const f = await runGit('-C', cacheRepo, 'fetch', 'origin');
  if (!f.ok) return { ok: false, refreshed: false, error: `fetch failed: ${f.output.slice(0, 200)}` };
  const r = await runGit('-C', cacheRepo, 'reset', '--hard', `origin/${marketplaceBranch}`);
  if (!r.ok) return { ok: false, refreshed: false, error: `reset failed: ${r.output.slice(0, 200)}` };
  setCacheTimestamp(cacheRepo);
  return { ok: true, refreshed: true };
}

/**
 * Task B2: replace an already-installed plugin's tree with the cache
 * clone's copy, in place. Never deletes the live install directory before
 * the new copy is staged — a crash mid-copy must not leave the user with no
 * plugin at all. The old tree is parked under `.old-<id>-<pid>` until the
 * swap fully succeeds, and is put BACK if anything throws in between.
 */
/** Update a plugin that came from git (`url` or `git-subdir`).
 *
 *  WHY THIS EXISTS: `update()` re-runs `installPlugin`, which returns
 *  `already_installed` as soon as the plugin directory exists — before it reaches any
 *  clone. Only `local` sources had a real upgrade path, so pressing Update on a git
 *  plugin rewrote nothing at all. That was 237 of the 302 live registry entries
 *  (measured 2026-08-31): the large majority of the store.
 *
 *  The order is deliberate and is the whole safety story: clone into a STAGING
 *  directory, and only once the clone AND the pin have both succeeded swap it into
 *  place — retiring the old tree first so it can be put back if the swap dies
 *  half-way. A failed update therefore leaves the working install exactly as it was,
 *  which a plain "delete then re-clone" could not promise. Mirrors
 *  upgradePluginFromLocal's staging/retire/rollback dance.
 */
export async function upgradePluginFromGit(entry: MarketplaceEntry): Promise<InstallResult> {
  const { id, sourceType, sourceRef } = entry;
  if (!SAFE_ID_RE.test(id)) return { status: 'failed', error: 'Invalid plugin id' };
  if (sourceType !== 'url' && sourceType !== 'git-subdir') {
    return { status: 'failed', error: `upgradePluginFromGit does not handle source type "${sourceType}"` };
  }
  if (needsPinButHasNone(entry)) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };
  fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  const targetDir = path.join(PLUGINS_DIR, id);
  const staging = path.join(PLUGINS_DIR, `.upgrade-${id}-${process.pid}`);
  const retired = path.join(PLUGINS_DIR, `.old-${id}-${process.pid}`);
  fs.rmSync(staging, { recursive: true, force: true });

  const fetched = sourceType === 'url'
    ? await installFromUrl(id, sourceRef, entry.sourceCommit, staging)
    : await installFromGitSubdir(id, sourceRef, entry.sourceSubdir || '', entry.sourceCommit, staging);

  // Nothing on disk has been touched yet — return the real git message untouched.
  if (fetched.status !== 'installed') {
    fs.rmSync(staging, { recursive: true, force: true });
    return fetched;
  }

  try {
    // WHY: a retired folder left by an earlier update whose cleanup failed (e.g. antivirus
    // holding a file) would make the rename below fail until the app restarts.
    try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* benign: best effort; the rename below reports any real problem */ }
    if (fs.existsSync(targetDir)) fs.renameSync(targetDir, retired);
    fs.renameSync(staging, targetDir);
  } catch (err: unknown) {
    // Put the old tree back if the swap died half-way — a user must never end up
    // with the plugin directory entirely gone.
    if (!fs.existsSync(targetDir) && fs.existsSync(retired)) {
      try { fs.renameSync(retired, targetDir); } catch { /* nothing better to do */ }
    }
    fs.rmSync(staging, { recursive: true, force: true });
    return { status: 'failed', error: `upgrade swap failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  // Cleanup AFTER the swap already succeeded; a failure here is not an upgrade failure.
  // WHY: the new version is already live, so a locked file in the old tree (Windows antivirus)
  // must not make the update report failure and keep the Update badge showing.
  try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* benign: harmless leftover, cleared before the next swap or at startup */ }
  return { status: 'installed', commit: fetched.commit };
}

export async function upgradePluginFromLocal(id: string, sourceRef: string, sourceMarketplace?: string, commit?: string): Promise<InstallResult> {
  if (!SAFE_ID_RE.test(id)) return { status: 'failed', error: 'Invalid plugin id' };
  // WHY (audit item 24): built-in plugins only ever move to the commit this app was built with.
  const pin = isBundledPlugin(id) ? getBundledPin(id) : undefined;
  if (isBundledPlugin(id) && !pin) return { status: 'failed', error: 'This app build has no pinned version for this built-in plugin.' };
  if (pin) { sourceRef = pin.sourceRef; sourceMarketplace = 'youcoded'; }
  const cacheRepo = path.join(CACHE_DIR, getCacheRepoName(sourceMarketplace));
  // WHY (security apparatus, 2026-11): third-party `local` plugins update to the catalog's scanned
  // commit only (see installFromLocal); no commit means no update rather than an unscanned one.
  const thirdPartyPin = !pin && !isOwnMarketplace(sourceMarketplace);
  if (thirdPartyPin && !commit) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };
  const pinned = pin ? { commit: pin.commit, sourceRef: pin.sourceRef, from: 'youcoded' }
    : thirdPartyPin ? { commit: commit!, sourceRef, from: sourceMarketplace } : null;
  if (pinned) {
    const m = await materializePinnedSource(cacheRepo, pinned.commit, pinned.sourceRef, pinned.from);
    if (!m.ok) return { status: 'failed', error: m.error };
  }
  const sourceDir = path.join(cacheRepo, sourceRef);
  // Security: prevent sourceRef from escaping the cache directory (e.g. "../../.ssh")
  if (!isContainedIn(sourceDir, cacheRepo)) return { status: 'failed', error: 'Invalid source ref (path traversal blocked)' };
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) return { status: 'failed', error: `Source not found in cache: ${sourceRef}` };
  // WHY: same symlink-escape guard as copyLocalSource, for the upgrade copy path.
  if (!(await isRealPathContainedIn(sourceDir, cacheRepo))) return { status: 'failed', error: 'Invalid source ref (path traversal blocked)' };
  fs.mkdirSync(PLUGINS_DIR, { recursive: true });
  const targetDir = path.join(PLUGINS_DIR, id);
  const staging = path.join(PLUGINS_DIR, `.upgrade-${id}-${process.pid}`);
  const retired = path.join(PLUGINS_DIR, `.old-${id}-${process.pid}`);
  try {
    // Stale leftovers from a killed prior attempt (same id, same pid never
    // recurs in practice, but be defensive) must not make copyDirSync merge
    // into a half-written staging dir.
    fs.rmSync(staging, { recursive: true, force: true });
    copyDirSync(sourceDir, staging);
    if (pin) await writePinMarker(staging, pin.commit);
    // WHY: clear a retired folder left by an earlier update whose cleanup failed, or the rename below fails.
    try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* benign: best effort; the rename below reports any real problem */ }
    if (fs.existsSync(targetDir)) fs.renameSync(targetDir, retired);
    fs.renameSync(staging, targetDir);
  } catch (err: any) {
    // WHY: put the old tree back if the swap died half-way — a user must
    // never end up with the plugin directory entirely gone.
    if (!fs.existsSync(targetDir) && fs.existsSync(retired)) {
      try { fs.renameSync(retired, targetDir); } catch { /* nothing better to do */ }
    }
    fs.rmSync(staging, { recursive: true, force: true });
    return { status: 'failed', error: `upgrade copy failed: ${err?.message || String(err)}` };
  }
  // WHY: deleting the retired tree is cleanup AFTER the swap already
  // succeeded — the new files are live at targetDir at this point. A
  // failure here (e.g. Windows still holding a file in the old tree open)
  // must not be reported as an upgrade failure: the upgrade DID work, and
  // reporting 'failed' would both lie about what's on disk and skip
  // registerPluginInstall below, leaving installed_plugins.json stuck on
  // the old version forever (the app would retry the "upgrade" every
  // launch). Leaving `.old-<id>-<pid>` behind is harmless clutter, not a
  // correctness problem, so this is swallowed rather than surfaced.
  try {
    fs.rmSync(retired, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup only — see WHY above */
  }
  // Register with the REAL version read off the newly-swapped-in disk copy,
  // not a hardcoded '1.0.0' — this is the whole point of the upgrade path.
  const version = readPluginVersion(targetDir) ?? '1.0.0';
  try {
    await registerPluginInstall({ id, installPath: targetDir, version });
  } catch (err: any) {
    return { status: 'failed', error: `Registry write failed: ${err?.message || String(err)}` };
  }
  // A third-party pin reports the commit it landed on so the Update badge clears (see skill-provider).
  return thirdPartyPin ? { status: 'installed', commit } : { status: 'installed' };
}

/**
 * Fix (Track B final review, Finding F1): remove stale `.old-<id>-<pid>` /
 * `.upgrade-<id>-<pid>` directories left behind by an upgradePluginFromLocal()
 * that was killed mid-swap. Name-PREFIX match only (`.old-` / `.upgrade-`,
 * not the full name) — desktop's staging names carry a `-<pid>` suffix that
 * a kill leaves permanently mismatched with the current process's pid, so an
 * exact-name check would never find it. Deliberately narrow so a real
 * plugin id — which SAFE_ID_RE forbids from starting with "." — can never be
 * swept by mistake. Matches Android's LocalSkillProvider.sweepStaleUpgradeDirs()
 * (Task B5 review round 2, Finding 1b).
 */
export function sweepStaleUpgradeDirs(): void {
  let children: fs.Dirent[];
  try {
    children = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true });
  } catch {
    return; // directory doesn't exist yet — nothing to sweep
  }
  for (const child of children) {
    if (!child.isDirectory()) continue;
    if (!child.name.startsWith('.old-') && !child.name.startsWith('.upgrade-')) continue;
    const target = path.join(PLUGINS_DIR, child.name);
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (err: any) {
      console.warn(`[plugin-installer] could not fully sweep stale ${child.name}: ${err?.message || String(err)}`);
    }
  }
}

// After a `--depth 1` clone, HEAD is whatever the default branch is right now;
// the catalog listed (and scanned) one specific commit. GitHub serves any
// reachable sha to a shallow fetch, so fetch that sha and detach onto it.
// On failure git's own output is returned untouched — "unknown sha" and
// "network is down" read completely differently and the user must see which.
export async function pinToCommit(dir: string, commit: string): Promise<{ ok: boolean; output: string; commit?: string }> {
  const fetched = await runGit('-C', dir, 'fetch', '--depth', '1', 'origin', commit);
  if (!fetched.ok) return fetched;
  const checked = await runGit('-C', dir, 'checkout', '--detach', commit);
  if (!checked.ok) return checked;
  // Report the FULL sha we landed on: the package record stores it and the
  // marketplace's Update check reads it back against the catalog's sourceCommit,
  // which is a full sha — comparing a short sha to a full one never matches.
  const head = await runGit('-C', dir, 'rev-parse', 'HEAD');
  return { ok: true, output: checked.output, commit: head.ok ? head.output.trim() : commit };
}

// A stalled download is its own sentence; the git step it happened in means nothing to the person.
function gitError(step: string, output: string): string {
  return output === STALLED_DOWNLOAD ? output : `${step}: ${output.slice(0, 200)}`;
}

async function installFromUrl(id: string, url: string, commit?: string, targetOverride?: string): Promise<InstallResult> {
  // Security: only allow HTTPS git URLs to prevent ext::, file://, ssh:// attacks
  if (!url.startsWith('https://')) {
    return { status: 'failed', error: 'Only HTTPS git URLs are supported' };
  }
  // targetOverride lets upgradePluginFromGit clone into a STAGING directory so a
  // failed update never touches the copy the user already has installed.
  const targetDir = targetOverride ?? path.join(PLUGINS_DIR, id);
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
  if (!subdir) return { status: 'failed', error: 'Missing sourceSubdir for git-subdir source' };
  // Security: only allow HTTPS git URLs
  if (!repoUrl.startsWith('https://')) {
    return { status: 'failed', error: 'Only HTTPS git URLs are supported' };
  }

  const tmpDir = path.join(os.tmpdir(), `plugin-staging-${id}-${Date.now()}`);
  try {
    const cloneResult = await runGit('clone', '--depth', '1', '--filter=blob:none', '--sparse', repoUrl, tmpDir);
    if (!cloneResult.ok) return { status: 'failed', error: gitError(`git clone failed`, cloneResult.output) };

    const sparseResult = await runGit('-C', tmpDir, 'sparse-checkout', 'set', subdir);
    if (!sparseResult.ok) return { status: 'failed', error: gitError(`sparse-checkout failed`, sparseResult.output) };

    // Pin AFTER the sparse paths are configured, never before: `checkout --detach`
    // materialises whatever the sparse config allows at that moment, so pinning
    // first would defeat the sparse clone and pull down the whole tree.
    let pinnedCommit: string | undefined;
    if (commit) {
      const pinned = await pinToCommit(tmpDir, commit);
      if (!pinned.ok) return { status: 'failed', error: gitError(`could not check out the listed version ${commit}`, pinned.output) };
      pinnedCommit = pinned.commit;
    }

    const sourceDir = path.join(tmpDir, subdir);
    // WHY: audit SC-10 — never copy from outside the checkout even if `subdir` holds `..`.
    if (!isContainedIn(sourceDir, tmpDir)) return { status: 'failed', error: 'Invalid plugin subdirectory' };
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      return { status: 'failed', error: `Subdirectory not found after checkout: ${subdir}` };
    }
    // WHY: `subdir` may itself be a symlink to a folder outside the checkout (SC-10).
    if (!(await isRealPathContainedIn(sourceDir, tmpDir))) return { status: 'failed', error: 'Invalid plugin subdirectory' };

    // See installFromUrl: targetOverride is the staging path used by upgrades.
    const targetDir = targetOverride ?? path.join(PLUGINS_DIR, id);
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    copyDirSync(sourceDir, targetDir);
    return { status: 'installed', commit: pinnedCommit };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function installPlugin(entry: MarketplaceEntry): Promise<InstallResult> {
  const { id, sourceRef } = entry;
  // WHY (audit item 24): a built-in plugin is always our own marketplace folder at the pinned
  // commit, whatever the fetched index says about its source.
  const sourceType = isBundledPlugin(id) ? 'local' : entry.sourceType;
  if (!id) return { status: 'failed', error: 'Missing plugin id' };
  // Security: validate plugin ID to prevent path traversal (e.g. "../../.ssh")
  if (!SAFE_ID_RE.test(id)) return { status: 'failed', error: 'Invalid plugin id' };

  // Refuse before touching anything (see needsPinButHasNone).
  if (needsPinButHasNone(entry)) return { status: 'failed', error: UNVERIFIABLE_PLUGIN_ERROR };

  // Guard: already in progress
  if (installsInProgress.has(id)) return { status: 'installing' };
  installsInProgress.add(id);

  // WHY: set only once the "already installed" guards below have passed, i.e. once we know
  // no working install of this plugin exists. Every failure path after that point may
  // safely delete this folder; a failure before it must never touch an existing install.
  let ownedTargetDir: string | null = null;
  // Async rm: the main process must not block (performance rule 1 / blocking-call ratchet).
  const discardFailedInstall = async () => {
    if (!ownedTargetDir) return;
    try { await fs.promises.rm(ownedTargetDir, { recursive: true, force: true }); } catch { /* best effort */ }
  };

  try {
    // Guard: already installed via Claude Code
    if (hasConflict(id)) return { status: 'already_installed', via: 'Claude Code' };

    // Ensure the marketplace plugins dir exists — git clone and sparse checkout
    // both fail if parent dirs are missing.
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });

    // Guard: already installed via YouCoded
    const targetDir = path.join(PLUGINS_DIR, id);
    const dotJson = path.join(targetDir, '.claude-plugin', 'plugin.json');
    if (fs.existsSync(targetDir) && (fs.existsSync(dotJson) || fs.existsSync(path.join(targetDir, 'plugin.json')))) {
      return { status: 'already_installed', via: 'YouCoded' };
    }
    ownedTargetDir = targetDir;

    let result: InstallResult;
    switch (sourceType) {
      case 'local':
        // Phase 3a: pass sourceMarketplace so the installer clones the right repo.
        // Pass entry.version so the cache refreshes when a package bumped mid-TTL.
        result = await installFromLocal(id, sourceRef, entry.sourceMarketplace, entry.version, entry.sourceCommit);
        break;
      case 'url':
        result = await installFromUrl(id, sourceRef, entry.sourceCommit);
        break;
      case 'git-subdir':
        result = await installFromGitSubdir(id, sourceRef, entry.sourceSubdir || '', entry.sourceCommit);
        break;
      default:
        result = { status: 'failed', error: `Unknown source type: ${sourceType}` };
    }

    // WHY: a failed clone/pin can leave a half-written folder that already holds a
    // plugin.json, which the guard above reads as "installed" on every retry.
    if (result.status === 'failed') await discardFailedInstall();

    if (result.status === 'installed') {
      ensurePluginJson(id, entry);
      // Wire the plugin into Claude Code's four registries. Without this,
      // /reload-plugins reports "0 new plugins" because the loader never scans
      // the filesystem — it only iterates enabledPlugins from settings.json.
      try {
        await registerPluginInstall({
          id,
          installPath: path.join(PLUGINS_DIR, id),
          // WHY: read the version that just landed on disk first — installFromLocal
          // may have refreshed the cache to a newer copy than entry.version knew
          // about. Fall back to the marketplace entry, then a static default,
          // so Task B3's reconciler always has a real number to compare against
          // instead of a permanent, never-updating '1.0.0'.
          version: readPluginVersion(path.join(PLUGINS_DIR, id)) ?? entry.version ?? '1.0.0',
          description: entry.description,
          author: entry.author,
        });
      } catch (err: any) {
        // WHY: the files are on disk but Claude Code was never told about them. Leaving
        // them made every retry answer "already installed" (the guard looks for
        // plugin.json), so the user could never fix it. Safe to delete: the guard proved
        // no working install existed before this attempt.
        await discardFailedInstall();
        return { status: 'failed', error: `Registry write failed: ${err?.message || String(err)}` };
      }
      // Decomposition v3 §9.5: run postInstall AFTER registry wiring so a
      // failing script never leaves orphan registry entries pointing at a
      // half-installed plugin. Gated on the trusted-org allowlist. Failures
      // log but don't fail the install — files and registry are already in
      // place.
      if (isPostInstallTrusted(entry)) {
        const { ok, output } = await runShell(entry.postInstall!, path.join(PLUGINS_DIR, id));
        if (!ok) {
          console.warn(`[plugin-installer] postInstall failed for ${id}: ${output.slice(0, 200)}`);
        }
      }
    }

    return result;
  } catch (err: any) {
    // WHY: same stale-folder trap if anything threw after files were copied.
    await discardFailedInstall();
    return { status: 'failed', error: err?.message || 'Unknown error' };
  } finally {
    installsInProgress.delete(id);
  }
}

/**
 * What an uninstall did. `ok:false` has three reasons, and only ONE is a failure the person should hear about (card #134 round 4):
 *  - 'id-refused' / 'path-refused': the id failed the safety check or resolved outside the plugins folder. Nothing was deleted
 *    and nothing could be — the settings entry should still be cleared by the caller, exactly as before.
 *  - 'delete-failed': a delete was attempted and the folder is STILL there afterwards. `unregistered` says whether Claude Code's
 *    own registries had already let go of it (so a retry only has the folder left to do).
 */
export type UninstallOutcome =
  | { ok: true }
  | { ok: false; reason: 'id-refused' | 'path-refused' }
  // `detail` is PLAIN words for the screen ("permission denied"), or '' when the error code is not one we can explain —
  // never the raw system message, which carries a file path. The raw message goes to the log only.
  | { ok: false; reason: 'delete-failed'; unregistered: boolean; detail: string };

/** The error code of a failed delete in plain words, or '' when unknown (better no reason than a made-up one). */
function plainDeleteReason(err: unknown): string {
  switch ((err as { code?: string } | null)?.code) {
    case 'EBUSY': return 'it is in use by another program';
    case 'EPERM': case 'EACCES': return 'permission denied';
    case 'EROFS': return 'the disk is read-only';
    default: return '';
  }
}

export async function uninstallPlugin(id: string): Promise<UninstallOutcome> {
  // Security: validate plugin ID to prevent path traversal → arbitrary directory deletion
  if (!SAFE_ID_RE.test(id)) return { ok: false, reason: 'id-refused' };
  let unregistered = false;
  const stillThere = (p: string) => fs.promises.stat(p).then(() => true, () => false);
  const attempted: string[] = [];
  let firstErr: unknown;
  // WHY collected, not thrown at once (round 4 review): a legacy folder whose delete threw used to be reported ok because only the
  // main folder was checked afterwards. Every folder we tried is now checked at the end.
  // Async delete (also takes the two blocking rmSync calls off the main process's one thread).
  const tryRemove = async (dir: string) => {
    attempted.push(dir);
    try { await fs.promises.rm(dir, { recursive: true, force: true }); }
    catch (err) { if (firstErr === undefined) firstErr = err; }
  };
  try {
    // Remove from all four Claude Code registries first so /reload-plugins
    // stops trying to load a directory we're about to delete.
    try { await unregisterPluginInstall(id); unregistered = true; } catch {}

    const targetDir = pluginInstallDir(id);
    // Double-check: resolved path must stay within plugins directory
    if (!isContainedIn(targetDir, PLUGINS_DIR)) return { ok: false, reason: 'path-refused' };
    if (fs.existsSync(targetDir)) await tryRemove(targetDir);
    // Clean up stale install locations from earlier YouCoded versions:
    //   (a) ~/.claude/plugins/<id>/                         (pre-registry)
    //   (b) ~/.claude/marketplaces/youcoded/plugins/<id>/ (first registry fix, wrong path)
    const legacyDirs = [
      path.join(os.homedir(), '.claude', 'plugins', id),
      path.join(os.homedir(), '.claude', 'marketplaces', 'youcoded', 'plugins', id),
    ];
    for (const legacyDir of legacyDirs) {
      const parent = path.dirname(legacyDir);
      if (fs.existsSync(legacyDir) && isContainedIn(legacyDir, parent)) await tryRemove(legacyDir);
    }
    // A delete that threw is only a failure if one of the folders is still there; a folder gone anyway is nothing to report.
    for (const dir of attempted) {
      if (await stillThere(dir)) throw firstErr ?? new Error('folder still present');
    }
    return { ok: true };
  } catch (err) {
    console.warn(`[plugin-installer] could not delete ${id}: ${err instanceof Error ? err.message : String(err)}`);   // raw message (has a path): log only
    return { ok: false, reason: 'delete-failed', unregistered, detail: plainDeleteReason(err) };
  }
}

export function isPluginInstalled(id: string): boolean {
  if (!SAFE_ID_RE.test(id)) return false; // Security: reject invalid IDs
  const targetDir = pluginInstallDir(id);
  return fs.existsSync(targetDir) && (
    fs.existsSync(path.join(targetDir, '.claude-plugin', 'plugin.json')) ||
    fs.existsSync(path.join(targetDir, 'plugin.json'))
  );
}
