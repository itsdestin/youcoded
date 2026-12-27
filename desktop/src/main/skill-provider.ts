import fs from 'fs';
import { fetchWithIdleLimit } from './fetch-idle';
import path from 'path';
import os from 'os';
import { scanSkills } from './skill-scanner';
import { SkillConfigStore } from './skill-config-store';
import { registerPrefRows } from './synced-prefs/bus';
import { installPlugin, uninstallPlugin, upgradePluginFromLocal, readPinMarker, materializePinnedSource, readPluginVersion, isPluginInstalled, marketplaceCacheDir, sweepStaleUpgradeDirs, type InstallResult, upgradePluginFromGit } from './plugin-installer';
import { withGitInstalled } from './git-on-demand';
import { pluginInstallDir } from './claude-code-registry';
import { folderHash, keepCopy, readGitHead } from './plugin-files';
import { copyAsOwnPlugin } from './plugin-own';
import { abilityList, hasUpdate, UPDATE_FIRST_MESSAGE, type ItemUpdate } from '../shared/update-available';
import type { SkillUpdateResult } from '../shared/skills-types';
import { PluginOffSwitch, BLOCKED_MESSAGE, turnedOffDir, detachPluginExtras } from './plugin-blocklist';
import { reconcileHooks } from './hook-reconciler';
import { reconcileMcp } from './mcp-reconciler';
import { log } from './logger';
import { bundledPluginIdsFor, isBundledPlugin } from '../shared/bundled-plugins';
import { hostOs } from './headless/host-bridge';
import { getBundledPin, planBundledSync } from './bundled-plugin-sync';
// The host the catalog is served from.
import { MARKETPLACE_API_HOST } from '../renderer/state/marketplace-api-client';
import type {
  SkillEntry, SkillFilters, ChipConfig,
} from '../shared/types';

const CLAUDE_PLUGINS_ROOT = path.join(os.homedir(), '.claude', 'plugins');

// A plugin id's folder: the old top-level install path first, then the marketplace folder.
function resolvePluginDir(id: string): string | null {
  const topLevel = path.join(CLAUDE_PLUGINS_ROOT, id);
  if (fs.existsSync(topLevel)) return topLevel;
  const marketplace = pluginInstallDir(id);
  if (fs.existsSync(marketplace)) return marketplace;
  return null;
}

// A null version has three causes (no plugin.json, unparsable, no "version"): say which was seen, never guess.
function describeManifestVersionState(dir: string): string {
  const candidates = [
    path.join(dir, 'plugin.json'),
    path.join(dir, '.claude-plugin', 'plugin.json'),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (typeof parsed.version !== 'string') return `${p} has no "version" field`;
      // Has a string version — readPluginVersion() would have returned it,
      // so this function is never called on this path in practice.
      return `${p} has version "${parsed.version}"`;
    } catch (err: any) {
      return `${p} exists but failed to parse: ${err?.message || String(err)}`;
    }
  }
  return `no plugin.json found at ${dir}/plugin.json or ${dir}/.claude-plugin/plugin.json`;
}

// Patterns that indicate sensitive content — stripped before upload
const SENSITIVE_PATTERNS = [
  /\.env$/i,
  /\.env\..*/i,
  /credentials\.json$/i,
  /secrets?\.(json|ya?ml|toml)$/i,
  /\.pem$/i,
  /\.key$/i,
  /token(s)?\.(json|txt)$/i,
];

const CACHE_DIR = path.join(os.homedir(), '.claude', 'youcoded-marketplace-cache');
const INDEX_CACHE = path.join(CACHE_DIR, 'index.json');
const DEFAULTS_CACHE = path.join(CACHE_DIR, 'curated-defaults.json');
const FEATURED_CACHE = path.join(CACHE_DIR, 'featured.json');

// GitHub raw content base URL — set this to your marketplace repo
// YOUCODED_MARKETPLACE_BRANCH overrides the branch for test harnesses.
const REGISTRY_BASE = `https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/${process.env.YOUCODED_MARKETPLACE_BRANCH || 'master'}`;

const INDEX_TTL = 24 * 60 * 60 * 1000; // 24 hours

// The Worker's catalog is the source of truth (type, origin, scan, capabilities), with GitHub's index.json as the
// fallback. YOUCODED_CATALOG_URL: tests point it at a fake; "" turns the catalog step off.
const CATALOG_URL = process.env.YOUCODED_CATALOG_URL ?? `${MARKETPLACE_API_HOST}/catalog`;
const CATALOG_CACHE = path.join(CACHE_DIR, 'catalog.json');

// Plugin off-switch (security runbook §5). YOUCODED_BLOCKLIST_URL: tests point it at a fake; ""
// skips the network and uses only the saved list.
const BLOCKLIST_URL = process.env.YOUCODED_BLOCKLIST_URL ?? `${MARKETPLACE_API_HOST}/security/blocked-plugins`;
// 1h, not 24h: the Worker already caches 5 min and CI refreshes hourly, so a newly
// published item shows up within the hour instead of the next day.
const CATALOG_TTL = 60 * 60 * 1000;
// A server that stalls must fail over to the cached copy in seconds, not after Node's ~300 s.
const LIST_TIMEOUT_MS = 15_000;

// `etag` is optional: only the catalog cache stores one, every other cache omits it.
interface CacheMeta { fetchedAt: number; etag?: string; }

const ownSkillsDir = (): string => path.join(os.homedir(), '.claude', 'skills');

/** Changes when a skill folder under ~/.claude/skills appears, goes, or has its SKILL.md rewritten. */
async function ownSkillsSignature(): Promise<string> {
  // benign: no folder or no SKILL.md is a signature of its own
  const names = await fs.promises.readdir(ownSkillsDir()).catch(() => [] as string[]);
  const stamps = await Promise.all(names.sort().map(async (name) => {
    const at = await fs.promises.stat(path.join(ownSkillsDir(), name, 'SKILL.md')).then((s) => s.mtimeMs, () => 0); // benign: not a skill (yet)
    return `${name}:${at}`;
  }));
  return stamps.join('|');
}

export class LocalSkillProvider {
  // Public so ThemeMarketplaceProvider can share the youcoded-skills.json packages map and marketplace IPC can read it.
  public configStore = new SkillConfigStore();
  private installedCache: SkillEntry[] | null = null;
  // What the person's own skills folder held when the list was last read (ownSkillsSignature).
  private ownSkillsSeen = '';
  // A list, not one slot: the command drawer and Antigravity's skills sync both listen.
  private cacheInvalidatedListeners: Array<() => void> = [];
  private onCacheInvalidated = (): void => { for (const l of this.cacheInvalidatedListeners) { try { l(); } catch { /* benign: one listener must not stop the rest */ } } };
  // At most one refetch per process for a built-in id missing from the index.
  private bundledIndexRefetchDone = false;
  // Plugin off-switch (plugin-blocklist.ts). A change drops the cached Library list.
  private offSwitch = new PluginOffSwitch(BLOCKLIST_URL, path.join(CACHE_DIR, 'blocked-plugins.json'), this.configStore,
    () => { this.installedCache = null; this.onCacheInvalidated(); });

  addCacheInvalidationListener(cb: () => void): void {
    this.cacheInvalidatedListeners.push(cb);
  }

  constructor() {
    // Built while the app is loading: a full disk must not stop the launch. Cache writes fail on their own later.
    try { if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true }); }
    catch (err) { log('WARN', 'SkillProvider', 'could not create the cache folder', { error: String(err) }); }
    registerPrefRows(...this.configStore.syncedRows());
  }

  // --- Discovery ---

  async listMarketplace(filters?: SkillFilters): Promise<SkillEntry[]> {
    let entries = await this.fetchIndex();
    // Plugin off-switch: a plugin found to be unsafe disappears from the store.
    const blocked = await this.offSwitch.getList();
    if (blocked.size > 0) entries = entries.filter(e => !PluginOffSwitch.isBlocked(blocked, e.id, e.catalog?.partOf?.id));

    // Apply filters
    if (filters?.type) entries = entries.filter(e => e.type === filters.type);
    if (filters?.category) entries = entries.filter(e => e.category === filters.category);
    if (filters?.query) {
      const q = filters.query.toLowerCase();
      entries = entries.filter(e =>
        e.displayName.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q)
      );
    }

    // Sort
    switch (filters?.sort) {
      case 'popular': entries.sort((a, b) => (b.installs || 0) - (a.installs || 0)); break;
      case 'newest': entries.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')); break;
      case 'rating': entries.sort((a, b) => (b.rating || 0) - (a.rating || 0)); break;
      case 'name': entries.sort((a, b) => a.displayName.localeCompare(b.displayName)); break;
      default: entries.sort((a, b) => (b.installs || 0) - (a.installs || 0)); break;
    }

    // Mark installed
    const installedMap = new Map((await this.getInstalled()).map(s => [s.id, s]));
    for (const entry of entries) {
      const local = installedMap.get(entry.id);
      if (local) {
        entry.installedAt = local.installedAt || new Date().toISOString();
      }
    }

    return entries;
  }

  async search(query: string): Promise<SkillEntry[]> {
    // Search installed skills first (always works offline), then merge marketplace results
    const q = query.toLowerCase();
    const installed = (await this.getInstalled()).filter(s =>
      s.displayName.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
    );
    const marketplace = await this.listMarketplace({ query }).catch(() => [] as SkillEntry[]);

    const seen = new Set(installed.map(s => s.id));
    const marketplaceOnly = marketplace.filter(s => !seen.has(s.id));
    return [...installed, ...marketplaceOnly];
  }

  // --- Single parts and your own versions ---

  /** Install one part of a bundle, or add it to a bundle already installed in part. */
  private async installPart(id: string, part: string): Promise<InstallResult> {
    const have = this.configStore.getPackages()[id];
    if (have && !have.parts) return { status: 'already_installed', via: 'YouCoded' };
    if (have) {
      // Adding a part refetches the plugin; a changed folder is kept as a copy by that same path.
      // That is also an update, so new abilities are never accepted here: only the Update button asks about them.
      const entry = (await this.fetchIndex()).find((e) => e.id === id);
      if (entry && hasUpdate(entry, have) && (await this.needsOk(id, entry))?.abilities) return { status: 'failed', error: UPDATE_FIRST_MESSAGE };
      const r = await this.update(id, true, part === '*' ? '*' : [part]);
      return r.ok ? { status: 'installed', type: 'plugin', ...(r.keptCopy ? { keptCopy: r.keptCopy } : {}) } : { status: 'failed', error: r.error ?? 'Install failed' };
    }
    if (part === '*') return this.install(id);
    return this.install(id, undefined, [part]);
  }

  /** A separate copy the person can change freely, remembering what it was made from. */
  async createOwn(id: string, name: string): Promise<{ ok: boolean; id?: string; error?: string }> {
    const from = this.configStore.getPackages()[id];
    const fromDir = from?.components.find((c) => c.type === 'plugin')?.path;
    if (!from || !fromDir) return { ok: false, error: 'Install it first, then create your own.' };
    if ((await this.offSwitch.getList()).has(id)) return { ok: false, error: BLOCKED_MESSAGE };
    const index = await this.fetchIndex().catch(() => [] as SkillEntry[]);
    const made = await copyAsOwnPlugin(fromDir, name, (own) => index.some((e) => e.id === own) || isPluginInstalled(own));
    if (!made.ok) return made;
    const fromName = from.name ?? index.find((e) => e.id === id)?.displayName ?? id;
    this.configStore.recordPackageInstall(made.id, {
      version: '1.0.0', source: 'user', installedAt: new Date().toISOString(), removable: true,
      name: made.name,
      basedOn: { id, name: fromName, version: from.version, ...(from.filesHash ? { contentId: from.filesHash } : {}) },
      filesHash: (await folderHash(made.dir)) || undefined,
      components: [{ type: 'plugin', path: made.dir }],
    });
    this.installedCache = null;
    this.onCacheInvalidated();
    try { await reconcileHooks(); } catch (e) { log('ERROR', 'SkillProvider', 'hook reconcile after create-your-own failed', { error: String(e) }); }
    try { await reconcileMcp(); } catch (e) { log('ERROR', 'SkillProvider', 'MCP reconcile after create-your-own failed', { error: String(e) }); }
    return { ok: true, id: made.id };
  }

  // --- Updates ---

  /** Installed plugins and prompts with a newer version listed (themes are added by the caller). */
  async listUpdates(): Promise<ItemUpdate[]> {
    const blocked = await this.offSwitch.getList();
    const installed = Object.entries(this.configStore.getPackages())
      .filter(([id, pkg]) => !id.startsWith('theme:') && !isBundledPlugin(id) && !blocked.has(id) && !pkg.turnedOff);
    if (installed.length === 0) return [];
    const index = new Map((await this.fetchIndex()).map((e) => [e.id, e]));
    const out: ItemUpdate[] = [];
    for (const [id, pkg] of installed) {
      const entry = index.get(id);
      if (!entry) continue;
      if (!hasUpdate(entry, pkg)) {
        if (entry.catalog?.scan?.status === 'caution' && !pkg.cautionAtInstall) out.push({ id, name: entry.displayName, kind: 'skill', caution: true });
        continue;
      }
      out.push((await this.needsOk(id, entry)) ?? { id, name: entry.displayName, kind: 'skill' });
    }
    return out;
  }

  /** Why updating this one needs a yes, or undefined when it does not. */
  private async needsOk(id: string, entry: SkillEntry): Promise<ItemUpdate | undefined> {
    const pkg = this.configStore.getPackages()[id];
    if (!pkg) return undefined;
    const dir = pkg.components.find((c) => c.type === 'plugin')?.path;
    const changed = !!dir && !!pkg.filesHash && (await folderHash(dir)) !== pkg.filesHash;
    // Nothing recorded (installed before this): we cannot tell what is new, so say all of it once.
    const abilities = abilityList(entry.catalog?.capabilities).filter((a) => !pkg.abilities?.includes(a));
    if (!changed && abilities.length === 0) return undefined;
    return { id, name: entry.displayName, kind: 'skill', ...(changed ? { changed } : {}), ...(abilities.length ? { abilities } : {}) };
  }

  // --- Local state ---

  async getInstalled(): Promise<SkillEntry[]> {
    await this.offSwitch.waitForLaunchCheck();
    const blocked = await this.offSwitch.getList();
    // WHY: the assistant or the person writes these straight to disk, with nothing to tell the app, so a new
    // skill stayed unlisted until a restart.
    const own = await ownSkillsSignature();
    if (this.installedCache && own !== this.ownSkillsSeen) { this.installedCache = null; this.onCacheInvalidated(); }
    this.ownSkillsSeen = own;
    if (!this.installedCache) {
      const scanned = scanSkills();
      const privateSkills = this.configStore.getPrivateSkills();

      // scanSkills() does not see marketplace installs, so add them from the recorded packages. No plugin-level card for a
      // plugin whose own skills are already listed.
      const installedPackages = this.configStore.getInstalledPlugins();
      const alreadyFoundIds = new Set([...scanned.map(s => s.id), ...privateSkills.map(s => s.id)]);
      const pluginsWithScannedSkills = new Set(
        scanned
          .map(s => s.pluginName)
          .filter((n): n is string => typeof n === 'string'),
      );
      const packageSkills: SkillEntry[] = [];
      for (const [id, pkg] of Object.entries(installedPackages) as Array<[string, any]>) {
        if (alreadyFoundIds.has(id)) continue;
        if (pluginsWithScannedSkills.has(id)) continue;
        packageSkills.push({
          id,
          displayName: id.split('-').map((w: string) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
          description: '',
          category: 'other',
          prompt: `/${id}`,
          source: 'marketplace',
          type: 'plugin',
          visibility: 'published',
          installedAt: pkg.installedAt,
        });
      }

      this.installedCache = [...scanned, ...privateSkills, ...packageSkills];
    }

    const overrides = this.configStore.getOverrides();
    return this.installedCache.map(skill => {
      const o = overrides[skill.id];
      const merged = o ? { ...skill, ...o } : skill;
      // Off-switch: mark the plugin (and each of its skills) so the Library draws "Turned off".
      if (!PluginOffSwitch.isBlocked(blocked, skill.id, skill.pluginName)) return merged;
      const row = blocked.get(skill.id) ?? (skill.pluginName ? blocked.get(skill.pluginName) : undefined);
      return { ...merged, blocked: row?.reason ? { reason: row.reason } : {} };
    });
  }

  async getLists(): Promise<Record<string, string[]>> {
    return this.configStore.getLists();
  }

  async setList(name: string, ids: string[] | null): Promise<Record<string, string[]>> {
    return this.configStore.setList(name, ids);
  }

  async getFavorites(): Promise<string[]> {
    return this.configStore.getFavorites();
  }

  async getChips(): Promise<ChipConfig[]> {
    return this.configStore.getChips();
  }

  // --- Mutations ---

  async install(id: string, part?: string, parts?: string[]): Promise<InstallResult> {
    if (part) return this.installPart(id, part);
    // Off-switch: never install a plugin found to be unsafe (a bundle member's bundle is checked
    // when the recursion below reaches it).
    if ((await this.offSwitch.getList()).has(id)) return { status: 'failed', error: BLOCKED_MESSAGE };
    const index = await this.fetchIndex();
    const entry = index.find(e => e.id === id);
    if (!entry) return { status: 'failed', error: `Skill not found in marketplace: ${id}` };

    // A member of a bundle is installed by installing the bundle. `parent !== id`: partOf comes from a background job,
    // and a self-reference would recurse for ever. One hop only.
    const parent = entry.catalog?.partOf?.id;
    if (parent && parent !== id) {
      const bundle = index.find(e => e.id === parent);
      if (!bundle?.catalog?.partOf) return this.install(parent);
      return { status: 'failed', error: `catalog error: ${id} and ${parent} both claim to be inside another item` };
    }

    if (entry.type === 'prompt') {
      const created = this.configStore.createPromptSkill({
        ...entry,
        source: 'marketplace',
        visibility: 'published',
        installedAt: new Date().toISOString(),
      });
      // Recorded like a plugin, or the update check skips it and it can never show as out of date.
      this.configStore.recordPackageInstall(created.id, {
        version: entry.version || '1.0.0',
        source: 'marketplace',
        installedAt: new Date().toISOString(),
        removable: true,
        ...(entry.catalog?.scan?.status === 'caution' ? { cautionAtInstall: true } : {}),
        // A prompt lives inside youcoded-skills.json, not in a plugin
        // directory, so there is no path to record.
        components: [],
      });
      this.installedCache = null;
      this.onCacheInvalidated();
      return { status: 'installed', type: 'prompt' };
    }

    // Plugin install — delegate to PluginInstaller
    const marketplaceEntry = entry as any;
    const result = await installPlugin({
      id: marketplaceEntry.id,
      sourceType: marketplaceEntry.sourceType || 'unknown',
      sourceRef: marketplaceEntry.sourceRef || '',
      sourceSubdir: marketplaceEntry.sourceSubdir,
      sourceMarketplace: marketplaceEntry.sourceMarketplace,
      // The commit the catalog scanned, and no fallback to sourceSha: that stale snapshot would freeze a plugin at an old
      // version while Update claimed success.
      sourceCommit: marketplaceEntry.catalog?.sourceCommit,
      description: marketplaceEntry.description,
      author: marketplaceEntry.author,
      // Lets a fresh install pick up a released fix at once instead of waiting out the 1 h cache.
      version: marketplaceEntry.version,
      // Decomposition v3 §9.5: pass through postInstall + recommends so
      // installer can run trusted-org-gated scripts / surface soft deps
      postInstall: marketplaceEntry.postInstall,
      recommends: marketplaceEntry.recommends,
      parts,
    });

    if (result.status === 'installed') {
      // Record the marketplace version so the update flow can detect a newer one.
      this.configStore.recordPackageInstall(id, {
        version: marketplaceEntry.version || '1.0.0',
        source: 'marketplace',
        installedAt: new Date().toISOString(),
        removable: true,
        // The commit actually checked out; the marketplace's update comparison is silent without it.
        ...(result.status === 'installed' && result.commit ? { commit: result.commit } : {}),
        ...(marketplaceEntry.catalog?.sourceTree ? { tree: marketplaceEntry.catalog.sourceTree } : {}),
        filesHash: (await folderHash(pluginInstallDir(id))) || undefined,
        abilities: abilityList(marketplaceEntry.catalog?.capabilities),
        ...(marketplaceEntry.catalog?.scan?.status === 'caution' ? { cautionAtInstall: true } : {}),
        ...(parts ? { parts } : {}),
        components: [{
          type: 'plugin',
          // New install location under our Claude Code marketplace root —
          // required for non-cache plugin loads (/reload-plugins) to resolve.
          path: pluginInstallDir(id),
        }],
      });
      this.installedCache = null;
      this.onCacheInvalidated();
      // The plugin may declare hooks that must be in settings.json before the next session.
      try { await reconcileHooks(); } catch (e) { log('ERROR', 'SkillProvider', 'hook reconcile after install failed', { error: String(e) }); }
      // Likewise its MCP servers; awaited so a failure is logged here.
      try { await reconcileMcp(); } catch (e) { log('ERROR', 'SkillProvider', 'MCP reconcile after install failed', { error: String(e) }); }
    }

    // Tag result so callers know a plugin (not prompt) was installed
    return { ...result, type: 'plugin' };
  }

  // Update re-runs the install with the latest entry over the same folder.
  async update(id: string, confirmed?: boolean, addParts?: string[] | '*'): Promise<SkillUpdateResult> {
    // Built-in plugins move only with the app (to the commit it was built with).
    if (isBundledPlugin(id)) return { ok: false, error: 'Built-in plugins are updated together with the app.' };
    if ((await this.offSwitch.getList()).has(id)) return { ok: false, error: BLOCKED_MESSAGE };
    const index = await this.fetchIndex();
    const entry = index.find(e => e.id === id);
    if (!entry) return { ok: false, error: `Skill not found in marketplace: ${id}` };

    const marketplaceEntry = entry as any;

    // Decided here, from what is on disk and listed right now: no screen can skip the question.
    const asks = confirmed ? undefined : await this.needsOk(id, marketplaceEntry);
    if (asks) return { ok: false, needsOk: asks };

    if (entry.type === 'prompt') {
      // Move the recorded version only after the content really changed on disk.
      const written = this.configStore.updatePromptSkill(id, entry);
      if (!written) return { ok: false, error: `${id} is not installed as a prompt` };
      this.configStore.updatePackageVersion(id, entry.version || '1.0.0');
      this.installedCache = null;
      this.onCacheInvalidated();
      return { ok: true, newVersion: entry.version };
    }

    // A partial install stays partial: whatever fetches the new copy trims it before it goes live.
    const before = this.configStore.getPackages()[id];
    const parts = before?.parts && addParts !== '*' ? [...new Set([...before.parts, ...(addParts ?? [])])] : undefined;

    // Plugin update: re-install at the same path, overwriting files
    const result = await installPlugin({
      id: marketplaceEntry.id,
      sourceType: marketplaceEntry.sourceType || 'unknown',
      sourceRef: marketplaceEntry.sourceRef || '',
      sourceSubdir: marketplaceEntry.sourceSubdir,
      sourceMarketplace: marketplaceEntry.sourceMarketplace,
      // Same pin as install() — see the comment there for why there is no
      // `?? sourceSha` fallback.
      sourceCommit: marketplaceEntry.catalog?.sourceCommit,
      description: marketplaceEntry.description,
      author: marketplaceEntry.author,
      // Decomposition v3 §9.5: pass through postInstall + recommends so
      // installer can run trusted-org-gated scripts / surface soft deps
      postInstall: marketplaceEntry.postInstall,
      recommends: marketplaceEntry.recommends,
      parts,
    });

    // `already_installed` via 'YouCoded' is ours to upgrade. Via 'Claude Code' is another owner's plugin: never write a
    // second copy or bump its version. No cast on `via`, so a rename cannot silently refuse every update.
    if (result.status === 'already_installed' && result.via !== 'YouCoded') {
      return {
        ok: false,
        error: `"${id}" was installed through Claude Code, not YouCoded. YouCoded does not manage that install and will not overwrite or version-track it.`,
      };
    }

    if (result.status === 'installed' || result.status === 'already_installed') {
      const installDir = pluginInstallDir(id);
      // installPlugin will not overwrite a local-source install, so replace the tree here or Update does nothing.
      let gitUpgradeCommit: string | undefined;
      let keptCopy: string | undefined;
      const installedHash = this.configStore.getPackage(id)?.filesHash;
      if (result.status === 'already_installed' && marketplaceEntry.sourceType === 'local') {
        // WHY: the catalog's scanned commit; third-party `local` plugins refuse to update without it.
        const upgradeResult = await upgradePluginFromLocal(id, marketplaceEntry.sourceRef || id, marketplaceEntry.sourceMarketplace, marketplaceEntry.catalog?.sourceCommit, installedHash, parts);
        if (upgradeResult.status !== 'installed') {
          return { ok: false, error: (upgradeResult as any).error ?? 'Update failed' };
        }
        // WHY: a pinned third-party update reports the commit it landed on; ours report none.
        gitUpgradeCommit = upgradeResult.commit;
        keptCopy = upgradeResult.keptCopy;
      } else if (result.status === 'already_installed'
                 && (marketplaceEntry.sourceType === 'url' || marketplaceEntry.sourceType === 'git-subdir')) {
        // Git sources return 'already_installed' before any clone. This clones into staging and swaps only on success.
        // WHY the flattened pin: the listing keeps the scanned commit under `catalog`.
        const upgradeResult = await upgradePluginFromGit({ ...marketplaceEntry, sourceCommit: marketplaceEntry.catalog?.sourceCommit, parts }, installedHash);
        if (upgradeResult.status !== 'installed') {
          return { ok: false, error: (upgradeResult as any).error ?? 'Update failed' };
        }
        gitUpgradeCommit = upgradeResult.commit;
        keptCopy = upgradeResult.keptCopy;
      }
      if (before?.parts) this.configStore.setPackageParts(id, parts);
      // plugin.json's version, the same number space as the index the screen compares with.
      const newVersion = readPluginVersion(installDir) ?? entry.version;
      // Record a commit only when files were rewritten, or a no-op clears the update badge.
      const landedCommit = result.status === 'installed' ? result.commit : gitUpgradeCommit;
      // WHY stamps only when files were rewritten: otherwise a no-op clears the Update badge.
      this.configStore.updatePackageVersion(id, newVersion || '1.0.0', landedCommit,
        result.status === 'installed' || keptCopy !== undefined || gitUpgradeCommit !== undefined || marketplaceEntry.sourceType === 'local'
          ? { tree: marketplaceEntry.catalog?.sourceTree, filesHash: (await folderHash(installDir)) || undefined, abilities: abilityList(marketplaceEntry.catalog?.capabilities) }
          : {});
      this.installedCache = null;
      this.onCacheInvalidated();

      // WHY no config check here: the old "required settings missing" result had no reader (no screen ever showed it)
      // and no registry entry declares a settings schema, so it was removed with the unused get/set-config channels.
      return { ok: true, newVersion, ...(keptCopy ? { keptCopy } : {}) };
    }

    return { ok: false, error: result.status === 'failed' ? (result as any).error : 'Update failed' };
  }

  // The plugin uninstall(id) would remove (null: a prompt skill only). Shared with the built-in-plugin guard, so a
  // skill id like `youcoded-chatsearch:chatsearch` cannot slip past it.
  async resolveUninstallTarget(id: string): Promise<string | null> {
    const installed = this.configStore.getInstalledPlugins();
    // Direct plugin-id match (e.g. marketplace card calling uninstall with the plugin id).
    if (installed[id]) return id;
    // Library skill cards send `plugin:skill` ids; "Uninstall" there removes the plugin that ships the skill.
    const scanned = await this.getInstalled();
    const parentPluginId = scanned.find(s => s.id === id)?.pluginName;
    return parentPluginId && installed[parentPluginId] ? parentPluginId : null;
  }

  /** `trash` moves a folder to the system's trash: a skill the person made is their work, never just deleted. */
  async uninstall(id: string, trash?: (folder: string) => Promise<void>): Promise<{ type: 'plugin' | 'prompt'; failed?: string; reload?: boolean }> {
    const pluginId = await this.resolveUninstallTarget(id);
    if (pluginId) {
      // WHY: without this a plugin's hooks and connected tools outlived Uninstall (see detachPluginExtras).
      await detachPluginExtras(pluginInstallDir(pluginId));
      // Work the person did themselves is set aside, not deleted: their own version, or an edited folder.
      const pkg = this.configStore.getPackages()[pluginId];
      const dir = pluginInstallDir(pluginId);
      if (pkg && (pkg.basedOn || (pkg.filesHash && (await folderHash(dir)) !== pkg.filesHash)) && fs.existsSync(dir)) await keepCopy(dir, pluginId);
      const outcome = await uninstallPlugin(pluginId);
      // Only a delete that was tried and left the folder behind is a failure: it stays listed so a retry can finish.
      // A refused id or a folder already gone clears the entry.
      if (outcome && outcome.ok === false && outcome.reason === 'delete-failed') {
        this.installedCache = null;
        this.onCacheInvalidated();
        const where = outcome.unregistered ? 'Claude Code no longer loads it, but ' : '';
        return { type: 'plugin', failed: `${where}its folder could not be deleted${outcome.detail ? ` (${outcome.detail})` : ''}. Try again to finish removing it`, reload: outcome.unregistered };
      }
      // A plugin turned off as unsafe is held outside the plugins folder: Remove deletes that too.
      await fs.promises.rm(turnedOffDir(pluginId), { recursive: true, force: true }).catch(() => {});
      this.configStore.removePluginInstall(pluginId);
      this.installedCache = null;
      this.onCacheInvalidated();
      return { type: 'plugin' };
    }

    // A skill written as a folder under ~/.claude/skills: removing the folder is what removes it.
    const folder = (await this.getInstalled()).find((s) => s.id === id && s.source === 'self')?.skillDir;
    if (folder && path.dirname(folder) === ownSkillsDir()) {
      if (!trash) return { type: 'prompt', failed: 'its folder can only be removed from the app on your computer' };
      try { await trash(folder); }
      catch (err) { return { type: 'prompt', failed: `its folder could not be moved to the trash (${err instanceof Error ? err.message : String(err)})` }; }
    }

    // Fallback: treat as a user-authored prompt skill.
    this.configStore.deletePromptSkill(id);
    this.installedCache = null;
    this.onCacheInvalidated();
    return { type: 'prompt' };
  }

  async setFavorite(id: string, favorited: boolean): Promise<void> {
    this.configStore.setFavorite(id, favorited);
  }

  async setChips(chips: ChipConfig[]): Promise<void> {
    this.configStore.setChips(chips);
  }

  // --- Sharing ---

  // Publish a person's own plugin to wecoded-marketplace as a pull request.
  async publish(id: string): Promise<{ prUrl: string }> {
    // Locate the plugin on disk — could be top-level (core toolkit clone)
    // or under the marketplace subtree (plugin-installer packages).
    const pluginDir = resolvePluginDir(id);
    if (!pluginDir) {
      throw new Error(`Plugin directory not found: ${id}`);
    }

    // Only user-created items may be published.
    const installed = await this.getInstalled();
    const skill = installed.find(s => s.id === id);
    if (!skill) {
      throw new Error(`Skill not found: ${id}`);
    }
    if (skill.source !== 'self' && skill.visibility !== 'private') {
      throw new Error('Only user-created skills can be published to the marketplace');
    }

    const UPSTREAM_REPO = 'itsdestin/wecoded-marketplace';
    const branchName = `plugin/${id}`;

    // 1. Collect plugin files, filtering out sensitive content
    const filesToUpload: { repoPath: string; localPath: string }[] = [];
    const allFiles = await this.walkPluginDirectory(pluginDir);

    for (const absPath of allFiles) {
      const relativePath = path.relative(pluginDir, absPath).replace(/\\/g, '/');

      // Strip sensitive files before upload.
      if (SENSITIVE_PATTERNS.some(re => re.test(relativePath))) {
        console.log(`[SkillProvider] Skipping sensitive file: ${relativePath}`);
        continue;
      }
      // Skip node_modules and .git
      if (relativePath.startsWith('node_modules/') || relativePath.startsWith('.git/')) {
        continue;
      }

      filesToUpload.push({
        repoPath: `plugins/${id}/${relativePath}`,
        localPath: absPath,
      });
    }

    if (filesToUpload.length === 0) {
      throw new Error('No files to upload (all files were filtered as sensitive)');
    }

    // File bodies go in the request: passed as command arguments they broke at Windows's 32 KB limit.
    const publishFiles: import('./github-fork-publish').PublishFile[] = [];
    for (const file of filesToUpload) {
      const raw = await fs.promises.readFile(file.localPath);
      publishFiles.push({ repoPath: file.repoPath, contentBase64: raw.toString('base64') });
    }

    // Fork, branch, upload and PR without the gh CLI. Author: the skill's own, else the signed-in login.
    const { forkPublish } = await import('./github-fork-publish');
    const result = await forkPublish({
      upstreamRepo: UPSTREAM_REPO,
      // WHY: wecoded-marketplace's default branch is not forkPublish's `main`.
      baseBranch: 'master',
      branchName,
      files: publishFiles,
      prTitle: `[Plugin] ${skill.displayName || id}`,
      prBody: (username) => [
        `## New Plugin: ${skill.displayName || id}`,
        '',
        skill.description ? `> ${skill.description}` : '',
        '',
        `- **Author:** ${skill.author || username}`,
        `- **Type:** ${skill.type || 'plugin'}`,
        `- **Category:** ${skill.category || 'other'}`,
        `- **Plugin ID:** \`${id}\``,
        '',
        `### What it does`,
        skill.description || '_No description provided_',
        '',
        `### Files`,
        filesToUpload.map(f => `- \`${f.repoPath}\``).join('\n'),
        '',
        '_Submitted via YouCoded Marketplace_',
      ].join('\n'),
    });
    return { prUrl: result.prUrl };
  }

  /** Recursively walk a plugin directory and return all file paths. */
  private async walkPluginDirectory(dir: string): Promise<string[]> {
    const results: string[] = [];
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Skip .git and node_modules directories
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        results.push(...await this.walkPluginDirectory(fullPath));
      } else {
        results.push(fullPath);
      }
    }
    return results;
  }

  // --- Migration ---

  ensureMigrated(): void {
    if (!this.configStore.configExists()) {
      const scanned = scanSkills();
      // Runs while the app is loading: keep the settings in memory rather than stop the launch.
      try { this.configStore.migrate(scanned.map(s => s.id)); }
      catch (err) { log('WARN', 'SkillProvider', 'could not write the first skills file', { error: String(err) }); }
    }
  }

  // Clears only the listing caches: this can run on every launch, so it must not
  // force the featured rail and curated defaults to be refetched too.
  async invalidateIndexCache(): Promise<void> {
    // Both caches: fetchIndex reads the catalog first, so clearing index.json alone would change nothing.
    for (const file of [CATALOG_CACHE, INDEX_CACHE]) {
      try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { /* best-effort */ }
    }
  }

  // `hero` and `rails` drive discovery; `skills` and `themes` stay for older clients.
  async getFeatured(): Promise<{ hero?: any[]; rails?: any[]; skills?: any[]; themes?: any[] }> {
    try {
      const cached = this.readCache<any>(FEATURED_CACHE, INDEX_TTL);
      if (cached) return cached;
      const resp = await fetch(`${REGISTRY_BASE}/featured.json`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      if (!resp.ok) {
        return this.readCache<any>(FEATURED_CACHE, Infinity) ?? { hero: [], rails: [] };
      }
      const data = await resp.json() as any;
      this.writeCache(FEATURED_CACHE, data);
      return data;
    } catch {
      return this.readCache<any>(FEATURED_CACHE, Infinity) ?? { hero: [], rails: [] };
    }
  }

  async getCuratedDefaults(): Promise<string[]> {
    try {
      const cached = this.readCache<string[]>(DEFAULTS_CACHE, INDEX_TTL);
      if (cached) return cached;
      const resp = await fetch(`${REGISTRY_BASE}/curated-defaults.json`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      if (!resp.ok) {
        // Stale cache beats nothing — first-run seeding is better with slightly
        // outdated defaults than with an empty list.
        return this.readCache<string[]>(DEFAULTS_CACHE, Infinity) ?? [];
      }
      // Registry uses "skills" key (not "defaults") — see curated-defaults.json
      const data = await resp.json() as { skills: string[] };
      const list = data.skills ?? [];
      this.writeCache(DEFAULTS_CACHE, list);
      return list;
    } catch {
      return this.readCache<string[]>(DEFAULTS_CACHE, Infinity) ?? [];
    }
  }

  /** Plugin off-switch: fetch the list and apply it (main.ts / headless-boot.ts, hourly). */
  enforceBlocklist(fetchImpl?: typeof fetch): Promise<{ turnedOff: string[]; turnedOn: string[] }> {
    return this.offSwitch.enforce(fetchImpl);
  }

  // --- Fetch helpers ---

  private async fetchIndex(): Promise<SkillEntry[]> {
    // 1. Fresh catalog cache.
    const cachedCatalog = this.readCache<SkillEntry[]>(CATALOG_CACHE, CATALOG_TTL);
    if (cachedCatalog) return cachedCatalog;
    // The response is several MB and asked for hourly, so send the ETag (304 keeps our copy). 503 is the kill switch.
    if (CATALOG_URL) {
      try {
        const prevTag = this.readCacheEtag(CATALOG_CACHE);
        const resp = await fetchWithIdleLimit(CATALOG_URL, prevTag ? { headers: { 'If-None-Match': prevTag } } : {});
        if (resp.status === 304) {
          const stale = this.readCache<SkillEntry[]>(CATALOG_CACHE, Infinity);
          if (stale) { this.touchCache(CATALOG_CACHE, prevTag); return stale; }
        } else if (resp.ok) {
          const body = await resp.json() as { entries?: SkillEntry[] };
          if (Array.isArray(body.entries)) {
            this.writeCache(CATALOG_CACHE, body.entries, resp.headers.get('ETag') ?? undefined);
            return body.entries;
          }
        }
        // A saved catalog beats the old-format list. Not on 503: that switch turns the catalog off.
        if (resp.status !== 503) {
          const stale = this.readCache<SkillEntry[]>(CATALOG_CACHE, Infinity);
          if (stale) return stale;
        }
      } catch {
        const stale = this.readCache<SkillEntry[]>(CATALOG_CACHE, Infinity);
        if (stale) return stale;
      }
    }
    // 3. Raw index.json on GitHub (pre-overhaul path, unchanged).
    const cached = this.readCache<SkillEntry[]>(INDEX_CACHE, INDEX_TTL);
    if (cached) return cached;
    try {
      const resp = await fetchWithIdleLimit(`${REGISTRY_BASE}/index.json`);
      if (resp.ok) {
        const data = await resp.json() as SkillEntry[];
        this.writeCache(INDEX_CACHE, data);
        return data;
      }
    } catch { /* fall through to the stale caches below */ }
    // Anything stale beats the bundled registry, whose ids cannot be installed. Offline first run: an empty list.
    return this.readCache<SkillEntry[]>(CATALOG_CACHE, Infinity)
      ?? this.readCache<SkillEntry[]>(INDEX_CACHE, Infinity)
      ?? [];
  }

  private readCache<T>(filePath: string, ttl: number): T | null {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const { fetchedAt, data } = JSON.parse(raw) as CacheMeta & { data: T };
      if (Date.now() - fetchedAt > ttl) return null;
      return data;
    } catch {
      return null;
    }
  }

  private writeCache(filePath: string, data: unknown, etag?: string): void {
    try {
      fs.writeFileSync(filePath, JSON.stringify({ fetchedAt: Date.now(), etag, data }), 'utf8');
    } catch { /* best-effort cache */ }
  }

  /** The ETag stored beside a cached body, regardless of how old the body is —
   *  a stale body is exactly when we want to ask the server "still this one?". */
  private readCacheEtag(filePath: string): string | undefined {
    try {
      return (JSON.parse(fs.readFileSync(filePath, 'utf8')) as CacheMeta).etag;
    } catch {
      return undefined;
    }
  }

  /** Reset a cache's TTL after a 304 without re-serialising megabytes of body. */
  private touchCache(filePath: string, etag?: string): void {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as CacheMeta & { data: unknown };
      fs.writeFileSync(filePath, JSON.stringify({ ...raw, fetchedAt: Date.now(), etag: etag ?? raw.etag }), 'utf8');
    } catch { /* best-effort cache */ }
  }


  // On every launch: install missing built-in plugins and upgrade older ones, so fixes reach people who have them.
  async reconcileBundledPlugins(): Promise<Array<{ id: string; action: 'installed' | 'upgraded' | 'unchanged' | 'skipped-dev' | 'failed'; from?: string; to?: string; error?: string; via?: string }>> {
    type ReconcileAction = 'installed' | 'upgraded' | 'unchanged' | 'skipped-dev' | 'failed';
    // Off-switch: a built-in plugin on the list must not be put back at launch.
    const blocked = await this.offSwitch.getList();
    const ids = bundledPluginIdsFor(hostOs()).filter((id) => !blocked.has(id));

    // WHY: ~/.claude is shared with the live app; a run-dev.sh copy must never rewrite the real install.
    if (process.env.YOUCODED_PROFILE && process.env.YOUCODED_BUNDLED_UPGRADE !== '1') {
      return ids.map((id) => ({ id, action: 'skipped-dev' as const }));
    }

    // Clear what a kill mid-upgrade left behind. After the dev guard, so a dev launch never changes the real ~/.claude.
    await sweepStaleUpgradeDirs();

    let index = await this.fetchIndex();
    // Once per process, and only the index cache: a built-in id can stay missing for good, and clearing everything
    // refetched the featured and default lists on every launch.
    if (!this.bundledIndexRefetchDone && ids.some((id) => !index.find((e) => e.id === id))) {
      this.bundledIndexRefetchDone = true;
      // WHY: a newly bundled plugin isn't in a day-old cached index; refetch once, only for this case.
      await this.invalidateIndexCache();
      index = await this.fetchIndex();
    }


    const out: Array<{ id: string; action: ReconcileAction; from?: string; to?: string; error?: string; via?: string }> = [];
    for (const id of ids) {
      const entry = index.find((e) => e.id === id);
      if (!entry) {
        out.push({ id, action: 'failed', error: `not in the marketplace index (${index.length} entries)` });
        continue;
      }

      const sourceRef = entry.sourceRef || id;
      const mp = entry.sourceMarketplace ?? 'youcoded';
      const installDir = pluginInstallDir(id);

      if (!isPluginInstalled(id)) {
        // Pass everything install() passes: a missing sourceSubdir or postInstall breaks a fresh built-in install.
        const r = await installPlugin({
          id,
          sourceType: entry.sourceType || 'local',
          sourceRef,
          sourceSubdir: entry.sourceSubdir,
          sourceMarketplace: mp,
          description: entry.description,
          author: entry.author,
          version: entry.version,
          // Not declared on SkillEntry.
          postInstall: (entry as any).postInstall,
          recommends: (entry as any).recommends,
        });
        if (r.status !== 'installed') {
          // Via 'Claude Code' is permanent and expected for a plugin Claude Code owns: passed up so it is logged as a warning.
          const via = r.status === 'already_installed' ? r.via : undefined;
          out.push({
            id,
            action: 'failed',
            via,
            error: via === 'Claude Code'
              ? `"${id}" was installed through Claude Code, not YouCoded. YouCoded does not manage that install and will not overwrite or version-track it.`
              : (r as any).error ?? `install did not complete (status: ${r.status})`,
          });
          continue;
        }

        // A null version can be a readable manifest with none (ensurePluginJson writes those), so record the entry's version:
        // otherwise the plugin is never managed and its hooks and MCP servers are not reconciled.
        const diskVersion = readPluginVersion(installDir);
        const version = diskVersion ?? entry.version;
        if (!version) {
          // Neither the manifest nor the marketplace entry has a version —
          // nothing to fall back to. This IS a real failure.
          out.push({ id, action: 'failed', error: `installed, but no version is available: ${describeManifestVersionState(installDir)}, and the marketplace entry has none either` });
          continue;
        }
        if (!diskVersion) {
          log('WARN', 'bundled-plugins', `falling back to the marketplace entry's version — ${describeManifestVersionState(installDir)}`, { id, installDir, fallbackVersion: version });
        }

        this.configStore.recordPackageInstall(id, {
          version,
          source: 'marketplace',
          installedAt: new Date().toISOString(),
          removable: true,
          components: [{ type: 'plugin', path: installDir }],
        });
        this.installedCache = null;
        this.onCacheInvalidated();
        out.push({ id, action: 'installed', to: version });
        continue;
      }

      // Compare with the PINNED commit's copy. If it cannot be fetched (offline), the installed copy stays.
      const pin = getBundledPin(id);
      if (!pin) {
        out.push({ id, action: 'failed', error: 'this app build has no pinned version for this built-in plugin' });
        continue;
      }
      // WHY before materialize: it deletes the cache folder and checks it out again with git, on every launch. A copy
      // already marked with this commit needs neither.
      if ((await readPinMarker(installDir)) === pin.commit) {
        out.push({ id, action: 'unchanged', from: readPluginVersion(installDir) ?? undefined });
        continue;
      }
      const cacheRepo = marketplaceCacheDir('youcoded', '');
      const prepared = await materializePinnedSource(cacheRepo, pin.commit, pin.sourceRef);
      const installed = readPluginVersion(installDir);
      if (!prepared.ok) {
        log('WARN', 'bundled-plugins', 'could not get the pinned version; keeping the installed copy', { id, error: prepared.error });
        out.push({ id, action: 'unchanged', from: installed ?? undefined });
        continue;
      }
      const available = readPluginVersion(marketplaceCacheDir('youcoded', pin.sourceRef));
      const plan = planBundledSync({
        installedVersion: installed,
        installedMarker: await readPinMarker(installDir),
        pin,
        pinnedVersion: available,
      });
      if (plan !== 'upgrade') {
        if (plan === 'keep-newer') log('INFO', 'bundled-plugins', 'installed copy is newer than this app\'s pinned one; keeping it', { id, installed, pinned: available });
        out.push({ id, action: 'unchanged', from: installed ?? undefined });
        continue;
      }

      const r = await upgradePluginFromLocal(id, pin.sourceRef, 'youcoded', undefined, this.configStore.getPackage(id)?.filesHash);
      if (r.status !== 'installed') {
        out.push({ id, action: 'failed', from: installed ?? undefined, to: available ?? undefined, error: (r as any).error ?? `upgrade did not complete (status: ${r.status})` });
        continue;
      }

      // The pin's plugin.json may (rarely) carry no version; only record one we actually read.
      const landed = readPluginVersion(installDir) ?? available;
      if (landed) this.configStore.updatePackageVersion(id, landed, undefined, { filesHash: (await folderHash(installDir)) || undefined });
      this.installedCache = null;
      this.onCacheInvalidated();
      out.push({ id, action: 'upgraded', from: installed ?? undefined, to: available ?? undefined });
    }
    return out;
  }

  /** For an Install or Update pressed on this computer; the built-ins that could not be fetched without Git follow. */
  gettingGitIfMissing<T extends object>(run: () => Promise<T>): Promise<T> {
    return withGitInstalled(run, () => { void this.ensureBundledPluginsInstalled(); });
  }

  private bundledRun: Promise<void> = Promise.resolve();

  // Runs at every launch and when setup ends; never rejects (callers do not wait for it). Queued behind a run
  // already going: two would clone into the same folder at once.
  ensureBundledPluginsInstalled(): Promise<void> {
    this.bundledRun = this.bundledRun.then(() => this.installBundledPlugins());
    return this.bundledRun;
  }

  private async installBundledPlugins(): Promise<void> {
    try {
      const results = await this.reconcileBundledPlugins();
      for (const r of results) {
        if (r.action !== 'unchanged' && r.action !== 'skipped-dev') {
          const level = r.action === 'failed' ? (r.via === 'Claude Code' ? 'WARN' : 'ERROR') : 'INFO';
          log(level, 'bundled-plugins', r.action, r);
        }
      }
      if (results.some((r) => r.action === 'installed' || r.action === 'upgraded')) {
        // Logged: otherwise a plugin upgrades while its hooks or MCP setup silently never land.
        try {
          await reconcileHooks();
        } catch (e) {
          log('ERROR', 'SkillProvider', 'hook reconcile after install failed', { error: String(e) });
        }
        try {
          await reconcileMcp();
        } catch (e) {
          log('ERROR', 'SkillProvider', 'MCP reconcile after install failed', { error: String(e) });
        }
      }
    } catch (err) {
      log('ERROR', 'bundled-plugins', 'reconcile failed', { error: String(err) });
    }
  }

  // Rewrite every tracked package's recorded version to what is on disk. A stale higher number (the index once kept
  // its own) means no later release ever looks newer. Idempotent; one bad record cannot stop the rest.
  async repairPackageVersions(): Promise<Array<{ id: string; from: string; to: string }>> {
    // The record file is the real ~/.claude one, shared with the built app: a dev instance must not rewrite it.
    if (process.env.YOUCODED_PROFILE && process.env.YOUCODED_BUNDLED_UPGRADE !== '1') {
      return [];
    }
    const repaired: Array<{ id: string; from: string; to: string }> = [];
    try {
      const packages = this.configStore.getPackages();
      for (const [id, pkg] of Object.entries(packages)) {
        try {
          // Non-plugin packages (prompt skills, themes) have no plugin.json
          // to compare against — nothing to repair.
          const pluginComponent = pkg.components.find((c) => c.type === 'plugin');
          if (!pluginComponent) continue;
          let diskVersion = readPluginVersion(pluginComponent.path);
          // Records migrated from the old config can point at a folder that never existed, so look where the plugin is.
          if (!diskVersion) {
            const fallbackDir = resolvePluginDir(id);
            if (fallbackDir) diskVersion = readPluginVersion(fallbackDir);
          }
          // Installs from before commits were recorded: a cloned plugin still knows its own.
          if (!pkg.commit) {
            const head = readGitHead(pluginComponent.path);
            if (head) this.configStore.updatePackageVersion(id, pkg.version, head);
          }
          if (!diskVersion || diskVersion === pkg.version) continue;
          // getPackages() returns live objects, so read the old value before the write changes it.
          const from = pkg.version;
          this.configStore.updatePackageVersion(id, diskVersion);
          repaired.push({ id, from, to: diskVersion });
        } catch (err) {
          log('WARN', 'bundled-plugins', 'package version repair failed for one package', { id, error: String(err) });
        }
      }
      if (repaired.length > 0) {
        log('INFO', 'bundled-plugins', 'repaired stale package-record versions from disk', { repaired });
      }
    } catch (err) {
      // WHY: called fire-and-forget at boot alongside ensureBundledPluginsInstalled()
      // — must never throw out of the launch path.
      log('ERROR', 'bundled-plugins', 'package version repair failed', { error: String(err) });
    }
    return repaired;
  }
}

