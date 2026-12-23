import fs from 'fs';
import { fetchWithIdleLimit } from './fetch-idle';
import { offlineOr } from './network-check';
import crypto from 'crypto';
import path from 'path';
import os from 'os';
import type {
  ThemeRegistryIndex,
  ThemeRegistryEntry,
  ThemeMarketplaceFilters,
  ThemeRegistryEntryWithStatus,
} from '../shared/theme-marketplace-types';
import { THEMES_DIR, listUserThemes, userThemeManifest } from './theme-watcher';
import { synthesizeLocalThemeEntries, type LocalThemeRecord } from './local-theme-synthesizer';
import { generateThemePreview } from './theme-preview-generator';
import { SkillConfigStore } from './skill-config-store';
import { themeFingerprint, themeFilesChanged } from '../shared/theme-fingerprint';
import { isNewerVersion } from '../shared/version-compare';
import type { ItemUpdate } from '../shared/update-available';
import type { ThemeInstallResult, ThemeUpdateResult } from '../shared/skills-types';
import { folderHash, keepCopy, previousPath } from './plugin-files';
import { formatBytes } from '../shared/format-bytes';

// Registry is fetched from this URL (GitHub Pages or raw GitHub)
// Every theme file the installer downloads must come from here (see fileProblem).
const THEME_FILES_ORIGIN = 'https://raw.githubusercontent.com/itsdestin/wecoded-themes/';
const REGISTRY_URL =
  'https://raw.githubusercontent.com/itsdestin/wecoded-themes/main/registry/theme-registry.json';

// Local cache for offline use
const CACHE_DIR = path.join(os.homedir(), '.claude', 'youcoded-cache');
const CACHE_PATH = path.join(CACHE_DIR, 'theme-registry.json');
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const STALE_LIST = 'did not match the reviewed version';

// Max total download size per theme (10 MB)
const MAX_THEME_SIZE_BYTES = 10 * 1024 * 1024;
// Time limits per download, so a stalled server ends as "failed" instead of "installing" for ever.

// The wecoded-themes CI limit, checked here so publishing fails early and clearly.
const MAX_PUBLISH_FILE_BYTES = 10 * 1024 * 1024;

// Slug must be kebab-case: lowercase letters, digits, hyphens only
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// `>=`: the manifest and preview can be written in the same millisecond.
export function isPreviewFresh(themeDir: string): boolean {
  const previewPath = path.join(themeDir, 'preview.png');
  const manifestPath = path.join(themeDir, 'manifest.json');
  try {
    if (!fs.existsSync(previewPath) || !fs.existsSync(manifestPath)) return false;
    return fs.statSync(previewPath).mtimeMs >= fs.statSync(manifestPath).mtimeMs;
  } catch {
    return false;
  }
}

export class ThemeMarketplaceProvider {
  private cachedIndex: ThemeRegistryIndex | null = null;
  private cacheTimestamp = 0;
  // The shared config store, so theme installs appear in the same packages map as skills.
  private configStore: SkillConfigStore | null = null;

  constructor(configStore?: SkillConfigStore) {
    this.configStore = configStore ?? null;
  }

  /** Drop the in-memory registry cache so the next list/detail call refetches. */
  invalidateRegistryCache(): void {
    this.cachedIndex = null;
    this.cacheTimestamp = 0;
  }

  /** Fetch registry (with cache), apply filters, annotate install status. */
  async listThemes(filters?: ThemeMarketplaceFilters): Promise<ThemeRegistryEntryWithStatus[]> {
    const index = await this.fetchRegistry();
    let themes = index.themes;

    // Apply filters
    if (filters?.source && filters.source !== 'all') {
      themes = themes.filter(t => t.source === filters.source);
    }
    if (filters?.mode && filters.mode !== 'all') {
      const wantDark = filters.mode === 'dark';
      themes = themes.filter(t => t.dark === wantDark);
    }
    if (filters?.features && filters.features.length > 0) {
      const wanted = new Set(filters.features);
      themes = themes.filter(t => t.features.some(f => wanted.has(f)));
    }
    if (filters?.query) {
      const q = filters.query.toLowerCase();
      themes = themes.filter(t =>
        t.name.toLowerCase().includes(q) ||
        t.author.toLowerCase().includes(q) ||
        (t.description?.toLowerCase().includes(q) ?? false),
      );
    }

    // Sort
    if (filters?.sort === 'name') {
      themes = [...themes].sort((a, b) => a.name.localeCompare(b.name));
    } else {
      // Default: newest first
      themes = [...themes].sort((a, b) =>
        (b.created ?? '').localeCompare(a.created ?? ''),
      );
    }

    // Annotate with install status
    const marketplaceEntries = themes.map(t => ({
      ...t,
      installed: this.isInstalled(t.slug),
    }));

    // Themes on disk that the marketplace does not list (built locally) become local entries.
    const localRecords: LocalThemeRecord[] = [];
    try {
      for (const slug of listUserThemes()) {
        try {
          const manifestPath = userThemeManifest(slug);
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
          const previewPath = path.join(THEMES_DIR, slug, 'preview.png');
          localRecords.push({
            slug,
            manifest,
            hasPreview: fs.existsSync(previewPath),
          });
        } catch (err) {
          console.warn(`[ThemeMarketplace] Skipping local theme ${slug}: failed to read manifest:`, err);
        }
      }
    } catch (err) {
      console.warn('[ThemeMarketplace] Failed to enumerate local themes:', err);
    }

    return synthesizeLocalThemeEntries(marketplaceEntries, localRecords);
  }

  /** Get a single theme's detail from the registry. */
  async getThemeDetail(slug: string): Promise<ThemeRegistryEntryWithStatus | null> {
    const index = await this.fetchRegistry();
    const entry = index.themes.find(t => t.slug === slug);
    if (!entry) return null;
    return { ...entry, installed: this.isInstalled(slug) };
  }

  // Theme files come only from our theme repo and must match the registry's fingerprints, so a swapped or corrupted
  // download is never written to disk and drawn into the app.
  static fileProblem(url: string, bytes: Buffer, expected: string | undefined, label: string): string | null {
    if (!url.startsWith(THEME_FILES_ORIGIN)) return `Theme file ${label} is not hosted by the theme store`;
    if (expected === undefined) return null;
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    return actual === expected.toLowerCase() ? null : `Theme file ${label} ${STALE_LIST}`;
  }

  async installTheme(slug: string): Promise<ThemeInstallResult & { keptCopy?: string }> {
    const result = await this.installThemeOnce(slug);
    return result.status === 'failed' && result.error ? { ...result, error: await offlineOr(result.error) } : result;
  }

  private async installThemeOnce(slug: string): Promise<ThemeInstallResult & { keptCopy?: string }> {
    const first = await this.downloadTheme(slug);
    if (!first.error?.endsWith(STALE_LIST)) return first;
    // The fingerprints come from a list cached for 15 minutes while files come from the store as it is now, so a
    // theme updated in between never matches. Read the list again once before reporting it.
    this.invalidateRegistryCache();
    return this.downloadTheme(slug);
  }

  // Download the manifest and assets, check and sanitize them, then write.
  private async downloadTheme(slug: string): Promise<ThemeInstallResult & { keptCopy?: string }> {
    try {
      // Validate slug
      if (!SAFE_SLUG_RE.test(slug)) {
        return { status: 'failed', error: 'Invalid theme slug' };
      }

      // Get registry entry
      const index = await this.fetchRegistry();
      const entry = index.themes.find(t => t.slug === slug);
      if (!entry) {
        return { status: 'failed', error: 'Couldn’t find that theme in the theme list.' };
      }

      // Download manifest
      const manifestRes = await fetchWithIdleLimit(entry.manifestUrl);
      if (!manifestRes.ok) {
        return { status: 'failed', error: `Failed to download manifest: ${manifestRes.status}` };
      }
      const manifestBytes = Buffer.from(await manifestRes.arrayBuffer());
      const manifestProblem = ThemeMarketplaceProvider.fileProblem(entry.manifestUrl, manifestBytes, entry.fileHashes?.['manifest.json'], 'manifest.json');
      if (manifestProblem) return { status: 'failed', error: manifestProblem };
      const manifestText = manifestBytes.toString('utf-8');

      // Validate + sanitize (imports sanitizeCSS for community themes)
      const { validateCommunityTheme } = await import('../renderer/themes/theme-validator');
      const theme = validateCommunityTheme(JSON.parse(manifestText));

      // Inject source: 'community' into the manifest
      const manifestWithSource = { ...theme, source: 'community' };

      const themeDir = path.join(THEMES_DIR, slug);
      // Every file is downloaded and checked BEFORE any is written: a failed update must leave the installed theme intact.
      let totalBytes = Buffer.byteLength(JSON.stringify(manifestWithSource));
      const downloads: Array<{ resolved: string; buffer: Buffer }> = [];

      if (entry.assetUrls) {
        for (const [relativePath, url] of Object.entries(entry.assetUrls)) {
          // Validate relative path (no path traversal)
          const resolved = path.resolve(themeDir, relativePath);
          if (!resolved.startsWith(themeDir + path.sep)) {
            return { status: 'failed', error: `This theme names a file that isn’t allowed: ${relativePath}` };
          }

          const assetRes = await fetchWithIdleLimit(url);
          if (!assetRes.ok) {
            return { status: 'failed', error: `Failed to download asset ${relativePath}: ${assetRes.status}` };
          }

          const buffer = Buffer.from(await assetRes.arrayBuffer());
          const assetProblem = ThemeMarketplaceProvider.fileProblem(url, buffer, entry.fileHashes?.[relativePath], relativePath);
          if (assetProblem) return { status: 'failed', error: assetProblem };
          totalBytes += buffer.length;
          if (totalBytes > MAX_THEME_SIZE_BYTES) {
            return { status: 'failed', error: 'Theme exceeds 10MB size limit' };
          }
          downloads.push({ resolved, buffer });
        }
      }

      // An update replaces the folder's files: keep a copy of a theme that was edited here (or that has
      // no recorded fingerprint), and remove what the new version dropped. Only files an install itself
      // recorded are removed.
      let keptCopy: string | undefined;
      const previous = this.configStore?.getPackage?.(`theme:${slug}`);
      if (previous && fs.existsSync(themeDir)) {
        if (!previous.filesHash || (await folderHash(themeDir)) !== previous.filesHash) {
          const backup = previousPath(`theme-${slug}`);
          await fs.promises.cp(themeDir, backup, { recursive: true });
          keptCopy = backup;
        }
        const written = new Set(downloads.map((d) => d.resolved));
        for (const relative of previous.themeFiles ?? []) {
          const old = path.resolve(themeDir, relative);
          if (old.startsWith(themeDir + path.sep) && !written.has(old)) await fs.promises.rm(old, { force: true });
        }
      }

      await fs.promises.mkdir(path.join(themeDir, 'assets'), { recursive: true });
      for (const { resolved, buffer } of downloads) {
        await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
        await fs.promises.writeFile(resolved, buffer);
      }

      // Write manifest last (theme-watcher triggers on manifest.json presence)
      await fs.promises.writeFile(
        path.join(themeDir, 'manifest.json'),
        JSON.stringify(manifestWithSource, null, 2),
        'utf-8',
      );

      // Recorded under "theme:<slug>", so it cannot collide with a skill id.
      if (this.configStore) {
        try {
          this.configStore.recordPackageInstall(`theme:${slug}`, {
            version: entry.version || '1.0.0',
            source: 'marketplace',
            installedAt: new Date().toISOString(),
            removable: true,
            // WHY: remember which file list we just installed so a later in-place edit (same
            // version number) is noticed. Undefined when the store listed no hashes -> stays quiet.
            themeFingerprint: themeFingerprint(entry),
            themeFiles: Object.keys(entry.assetUrls ?? {}),
            filesHash: (await folderHash(themeDir)) || undefined,
            components: [{
              type: 'theme',
              path: themeDir,
            }],
          });
        } catch (recordErr) {
          // Non-fatal — log and continue. The theme is still on disk.
          console.warn('[ThemeMarketplace] Failed to record package install:', recordErr);
        }
      }

      return { status: 'installed', ...(keptCopy ? { keptCopy } : {}) };
    } catch (err: any) {
      return { status: 'failed', error: err?.message ?? 'Unknown error' };
    }
  }

  /** Installed themes with a newer version or changed files in the store. */
  async listUpdates(): Promise<ItemUpdate[]> {
    const packages = this.configStore?.getPackages() ?? {};
    if (!Object.keys(packages).some((k) => k.startsWith('theme:'))) return [];
    const out: ItemUpdate[] = [];
    for (const theme of (await this.fetchRegistry()).themes) {
      const pkg = packages[`theme:${theme.slug}`];
      if (!pkg || !(isNewerVersion(pkg.version, theme.version) || themeFilesChanged(pkg.themeFingerprint, themeFingerprint(theme)))) continue;
      const changed = !!pkg.filesHash && (await folderHash(path.join(THEMES_DIR, theme.slug))) !== pkg.filesHash;
      out.push({ id: theme.slug, name: theme.name, kind: 'theme', ...(changed ? { changed } : {}) });
    }
    return out;
  }

  // Re-downloads over the same folder; the person's config is not touched.
  async updateTheme(slug: string, confirmed?: boolean): Promise<ThemeUpdateResult> {
    const recorded = this.configStore?.getPackage?.(`theme:${slug}`)?.filesHash;
    if (!confirmed && recorded && (await folderHash(path.join(THEMES_DIR, slug))) !== recorded) {
      const name = (await this.fetchRegistry()).themes.find((t) => t.slug === slug)?.name ?? slug;
      return { ok: false, needsOk: { id: slug, name, kind: 'theme', changed: true } };
    }
    // Re-install overwrites everything at the same path
    const result = await this.installTheme(slug);
    if (result.status === 'failed') {
      return { ok: false, error: result.error };
    }
    // installTheme already called recordPackageInstall with the latest version.
    // Read back the version from registry for the response.
    const index = await this.fetchRegistry();
    const entry = index.themes.find(t => t.slug === slug);
    return { ok: true, newVersion: entry?.version, ...(result.keptCopy ? { keptCopy: result.keptCopy } : {}) };
  }

  // Refuses to delete a theme the person made.
  async uninstallTheme(slug: string): Promise<{ status: 'uninstalled' | 'failed'; error?: string }> {
    try {
      if (!SAFE_SLUG_RE.test(slug)) {
        return { status: 'failed', error: 'Invalid theme slug' };
      }

      const themeDir = path.join(THEMES_DIR, slug);
      const manifestPath = path.join(themeDir, 'manifest.json');

      if (!fs.existsSync(manifestPath)) {
        return { status: 'failed', error: 'Theme not found on disk' };
      }

      // Read manifest and verify it's a community theme
      const raw = JSON.parse(await fs.promises.readFile(manifestPath, 'utf-8'));
      if (raw.source !== 'community') {
        return { status: 'failed', error: 'Only themes from the community can be uninstalled here.' };
      }

      // Edited here: set aside rather than deleted, as an edited plugin is.
      const recorded = this.configStore?.getPackage?.(`theme:${slug}`)?.filesHash;
      if (recorded && (await folderHash(themeDir)) !== recorded) await keepCopy(themeDir, `theme-${slug}`);
      await fs.promises.rm(themeDir, { recursive: true, force: true });

      // Mirror of install: remove the package entry.
      if (this.configStore) {
        try {
          this.configStore.removePackage(`theme:${slug}`);
        } catch (removeErr) {
          console.warn('[ThemeMarketplace] Failed to remove package entry:', removeErr);
        }
      }

      return { status: 'uninstalled' };
    } catch (err: any) {
      return { status: 'failed', error: err?.message ?? 'Unknown error' };
    }
  }

  // Publish a person's theme to wecoded-themes as a pull request (no gh CLI needed).
  async publishTheme(
    slug: string,
    opts: { existingEntry?: ThemeRegistryEntry } = {},
  ): Promise<{ prUrl: string; prNumber: number }> {
    if (!SAFE_SLUG_RE.test(slug)) {
      throw new Error('Invalid theme slug');
    }

    const themeDir = path.join(THEMES_DIR, slug);
    const manifestPath = path.join(themeDir, 'manifest.json');

    if (!fs.existsSync(manifestPath)) {
      throw new Error('Theme not found on disk');
    }

    // Verify the theme is a user theme (not community-installed)
    const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf-8'));
    if (manifest.source === 'community') {
      throw new Error('Cannot publish a theme installed from the marketplace');
    }

    const UPSTREAM_REPO = 'itsdestin/wecoded-themes';
    const isUpdate = !!opts.existingEntry;
    const branchName = isUpdate
      ? `update-theme/${slug}-${Date.now()}`
      : `theme/${slug}`;

    // A fresh local preview.png (theme-builder renders the canonical one) wins over our own capture.
    if (!isPreviewFresh(themeDir)) {
      try {
        await generateThemePreview(themeDir, manifest);
      } catch (err: any) {
        console.warn('[ThemeMarketplace] Preview generation failed (continuing without):', err.message);
      }
    } else {
      console.log('[ThemeMarketplace] Using existing fresh preview.png from theme-builder');
    }

    const filesToUpload: { repoPath: string; localPath: string; binary: boolean }[] = [];

    // The content hash goes into the manifest, so CI copies it and the app can detect local edits.
    const { computeThemeContentHash } = await import('./theme-content-hash');
    const contentHash = await computeThemeContentHash(themeDir);

    // Strip ephemeral fields, then bake in the content hash.
    const cleanManifest = { ...manifest };
    delete cleanManifest.source;
    delete cleanManifest.basePath;
    cleanManifest.contentHash = contentHash;

    filesToUpload.push({
      repoPath: `themes/${slug}/manifest.json`,
      localPath: manifestPath,
      binary: false,
    });

    // Add all assets
    const assetsDir = path.join(themeDir, 'assets');
    if (fs.existsSync(assetsDir)) {
      const assetFiles = await this.walkDirectory(assetsDir);
      for (const absPath of assetFiles) {
        const relativePath = path.relative(themeDir, absPath).replace(/\\/g, '/');
        filesToUpload.push({
          repoPath: `themes/${slug}/${relativePath}`,
          localPath: absPath,
          binary: !absPath.endsWith('.json') && !absPath.endsWith('.svg') && !absPath.endsWith('.css'),
        });
      }
    }

    const previewPath = path.join(themeDir, 'preview.png');
    if (fs.existsSync(previewPath)) {
      filesToUpload.push({
        repoPath: `themes/${slug}/preview.png`,
        localPath: previewPath,
        binary: true,
      });
    }

    // Checked before any API call, so an upload never stops half way.
    const oversized: { repoPath: string; bytes: number }[] = [];
    for (const file of filesToUpload) {
      // Skip the cleaned manifest — its size is computed at upload time, but
      // it's always small enough that this doesn't matter.
      if (file.repoPath.endsWith('manifest.json') && file.localPath === manifestPath) continue;
      try {
        const stat = await fs.promises.stat(file.localPath);
        if (stat.size > MAX_PUBLISH_FILE_BYTES) {
          oversized.push({ repoPath: file.repoPath, bytes: stat.size });
        }
      } catch {
        // File disappeared between collection and stat — let the upload loop report it
      }
    }
    if (oversized.length > 0) {
      const fmt = (b: number) => formatBytes(b); // 1000-based
      const list = oversized.map(f => `  • ${f.repoPath} (${fmt(f.bytes)})`).join('\n');
      throw new Error(
        `Cannot publish — the following files exceed the 10 MB registry limit:\n${list}\n\nResize or recompress them, then try again.`
      );
    }

    const publishFiles: import('./github-fork-publish').PublishFile[] = [];
    for (const file of filesToUpload) {
      const content = (file.repoPath.endsWith('manifest.json') && file.localPath === manifestPath)
        ? Buffer.from(JSON.stringify(cleanManifest, null, 2)).toString('base64')
        : (await fs.promises.readFile(file.localPath)).toString('base64');
      publishFiles.push({ repoPath: file.repoPath, contentBase64: content });
    }

    const prTitle = isUpdate
      ? `[Theme Update] ${manifest.name || slug}`
      : `[Theme] ${manifest.name || slug}`;

    const { forkPublish } = await import('./github-fork-publish');
    const result = await forkPublish({
      upstreamRepo: UPSTREAM_REPO,
      branchName,
      files: publishFiles,
      prTitle,
      prBody: (username) => [
        isUpdate
          ? `## Theme Update: ${manifest.name || slug}`
          : `## New Theme: ${manifest.name || slug}`,
        '',
        manifest.description ? `> ${manifest.description}` : '',
        '',
        `- **Author:** ${manifest.author || username}`,
        `- **Mode:** ${manifest.dark ? 'Dark' : 'Light'}`,
        `- **Slug:** \`${slug}\``,
        `- **Content hash:** \`${contentHash}\``,
        '',
        isUpdate
          ? '_Update submitted via YouCoded Theme Marketplace_'
          : '_Submitted via YouCoded Theme Marketplace_',
      ].join('\n'),
    });
    this.invalidatePRStatus(slug, result.username);
    this.invalidateRegistryCache();
    return { prUrl: result.prUrl, prNumber: result.prNumber };
  }

  // Created on first use; tests stub it before calling.
  private _prLookup: InstanceType<typeof import('./theme-pr-lookup').ThemePRLookup> | null = null;

  private get prLookup(): InstanceType<typeof import('./theme-pr-lookup').ThemePRLookup> {
    if (!this._prLookup) {
      // require(), not import(): main is CommonJS and this stays lazy.
      const { ThemePRLookup } = require('./theme-pr-lookup');
      this._prLookup = new ThemePRLookup();
    }
    return this._prLookup!;
  }

  // The publish state from the registry, the person's pull requests and a local hash. Errors give `unknown`, never a
  // throw.
  async resolvePublishStateForSlug(
    slug: string,
  ): Promise<import('../shared/theme-marketplace-types').PublishState> {
    // A hung lookup must not leave "Checking publish status…" on screen.
    const TIMEOUT_MS = 10_000;
    const timeout = new Promise<import('../shared/theme-marketplace-types').PublishState>(
      (resolve) => setTimeout(
        () => resolve({ kind: 'unknown', reason: 'lookup timed out — check network or gh auth' }),
        TIMEOUT_MS,
      ),
    );
    return Promise.race([this.resolvePublishStateInner(slug), timeout]);
  }

  private async resolvePublishStateInner(
    slug: string,
  ): Promise<import('../shared/theme-marketplace-types').PublishState> {
    const { resolvePublishState } = await import('../renderer/state/publish-state-resolver');
    const { computeThemeContentHashes, localHashFor } = await import('./theme-content-hash');

    if (!SAFE_SLUG_RE.test(slug)) {
      return { kind: 'unknown', reason: 'invalid slug' };
    }

    const themeDir = path.join(THEMES_DIR, slug);
    const manifestPath = path.join(themeDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return { kind: 'unknown', reason: 'theme not found on disk' };
    }

    // The registry matches on the manifest's free-text author; the pull request search needs the GitHub login.
    let manifestAuthor = '';
    try {
      const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf-8'));
      if (typeof manifest.author === 'string') manifestAuthor = manifest.author;
    } catch {
      return { kind: 'unknown', reason: 'GitHub not connected' };
    }

    let login = '';
    try {
      const { getGithubClient } = await import('./github-client');
      const client = getGithubClient();
      if (client) login = await client.fetchAuthedLogin();
    } catch { /* benign: falls back to the manifest author below */ }

    // WHY: the manifest author is only a fallback for the PR search when the
    // login can't be fetched; with neither we keep the old "not connected" answer.
    const prAuthor = login || manifestAuthor;
    if (!prAuthor) return { kind: 'unknown', reason: 'GitHub not connected' };
    const author = manifestAuthor || login;

    // All four lookups are independent — parallelize.
    const [index, openPR, recentlyMergedPR, localHashes] = await Promise.all([
      this.fetchRegistry().catch(() => null),
      this.prLookup.findOpenPR(slug, prAuthor),
      this.prLookup.findRecentlyMergedPR(slug, prAuthor),
      computeThemeContentHashes(themeDir),
    ]);

    const registryEntry = index?.themes.find(t => t.slug === slug && t.author === author) ?? null;
    // WHY: compare with the hash made the same way the registry's was (see theme-content-hash.ts), so a theme
    // published before the hash fix does not suddenly read as edited.
    const localHash = localHashFor(registryEntry?.contentHash, localHashes);

    return resolvePublishState({ registryEntry, openPR, recentlyMergedPR, localHash });
  }

  /** Invalidate PR-status cache for a given (slug, author). */
  invalidatePRStatus(slug: string, author: string): void {
    this.prLookup.invalidate(slug, author);
  }

  /** Recursively walk a directory and return all file paths. */
  private async walkDirectory(dir: string): Promise<string[]> {
    const results: string[] = [];
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...await this.walkDirectory(fullPath));
      } else {
        results.push(fullPath);
      }
    }
    return results;
  }

  /** Check if a community theme is installed locally. */
  isInstalled(slug: string): boolean {
    try {
      const manifestPath = path.join(THEMES_DIR, slug, 'manifest.json');
      return fs.existsSync(manifestPath);
    } catch {
      return false;
    }
  }

  // --- Internal ---

  private async fetchRegistry(): Promise<ThemeRegistryIndex> {
    // Return in-memory cache if fresh
    if (this.cachedIndex && Date.now() - this.cacheTimestamp < CACHE_TTL_MS) {
      return this.cachedIndex;
    }

    // Try fetching from remote with a 5s timeout so a dead/slow network falls
    // through to the disk cache instead of hanging the resolver.
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(REGISTRY_URL, { signal: ctrl.signal }).finally(() => clearTimeout(t));
      if (res.ok) {
        const index: ThemeRegistryIndex = await res.json();
        this.cachedIndex = index;
        this.cacheTimestamp = Date.now();
        // Write to disk cache (async, fire-and-forget — writeDiskCache swallows
        // its own errors, so `void` here is honest rather than a dropped catch)
        void this.writeDiskCache(index);
        return index;
      }
    } catch {
      // Network error — fall through to disk cache
    }

    // Fall back to disk cache
    const diskCache = this.readDiskCache();
    if (diskCache) {
      this.cachedIndex = diskCache;
      this.cacheTimestamp = Date.now();
      return diskCache;
    }

    // No cache at all — return empty registry
    return { version: 0, generatedAt: '', themes: [] };
  }

  private readDiskCache(): ThemeRegistryIndex | null {
    try {
      const raw = fs.readFileSync(CACHE_PATH, 'utf-8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  private async writeDiskCache(index: ThemeRegistryIndex): Promise<void> {
    try {
      await fs.promises.mkdir(CACHE_DIR, { recursive: true });
      await fs.promises.writeFile(CACHE_PATH, JSON.stringify(index), 'utf-8');
    } catch {
      // Non-critical — continue without caching
    }
  }
}
