import { useSettingsArrived } from './settings-arrived';
/**
 * MarketplaceContext: the data layer for the marketplace and library screens. Mounted at the
 * root, but fetches nothing until the first useMarketplace() consumer, so launch pays nothing.
 * Installed skills and favourites are read from SkillContext (one copy). SkillContext (command
 * drawer) and ThemeContext (DOM theming) are separate.
 */

import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { SkillEntry, PackageInfo, FeaturedData } from '../../shared/types';
import type { ThemeRegistryEntryWithStatus } from '../../shared/theme-marketplace-types';
import { useTheme } from './theme-context';
import type { LoadedTheme } from '../themes/theme-types';
import { themePreviewSrc } from '../themes/builtin/previews';
import { loadableThemeAddress } from '../themes/theme-file-address';
import { useSkills } from './skill-context';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';

// window.claude is typed for skills but not for theme.marketplace — cast via any
const claude = () => window.claude;
/** A failed read of the installed-packages map, told apart from an empty one. */
const PACKAGES_UNREAD = Symbol('packages-unread');

// Shared with main's launch upgrade check, so the badge and the upgrade cannot disagree.
import { isNewerVersion } from '../../shared/version-compare';
import { isBundledPlugin } from '../../shared/bundled-plugins';
import { isHiddenMaker, useHiddenMakers } from './hidden-makers';
import { themeFingerprint, themeFilesChanged } from '../../shared/theme-fingerprint';
import { hasUpdate } from '../../shared/update-available';
import { refreshUpdates } from './updates-store';

// ── Types ────────────────────────────────────────────────────────────────────

interface MarketplaceState {
  // Raw index data
  skillEntries: SkillEntry[];
  themeEntries: ThemeRegistryEntryWithStatus[];
  // Hero and rails curation; empty by default.
  featured: FeaturedData;
  // packages map from youcoded-skills.json: versions, sources and component paths.
  packages: Record<string, PackageInfo>;
  // Entry id → a newer version exists.
  updateAvailable: Record<string, boolean>;
  // Installed content (merged from all sources)
  installedSkills: SkillEntry[];
  favorites: string[];
  themeFavorites: string[];
  /** The theme list has answered (or failed) at least once since the first demand. */
  themesListed: boolean;
  installingIds: Set<string>;
  /** Which operation each in-flight key is running, so the footer can name it. */
  installOps: Map<string, InstallOp>;
  installError: Map<string, InstallFailure>;
  /** Forget one key's failure — the person dismissed it, or closed the page showing it. */
  dismissInstallError(key: string): void;
  // Loading/error state
  loading: boolean;
  error: string | null;
  /** Why the catalog read failed. Separate from `error`, which also carries skillsLoadError. */
  registryError: string | null;
  /** Why the installed-theme list alone failed; only the Library's Themes tab reports it. */
  themesError: string | null;
  /** Why the update check could not be read: a failed read must not look like "up to date". */
  packagesError: string | null;
}

interface MarketplaceActions {
  // Install/uninstall for any content type
  // `part` installs one part of a bundle ("skill:<name>"), or "*" for the rest of it.
  installSkill: (id: string, part?: string) => Promise<void>;
  uninstallSkill: (id: string) => Promise<void>;
  installTheme: (slug: string) => Promise<void>;
  uninstallTheme: (slug: string) => Promise<void>;
  // Update an installed entry to the latest version
  update: (id: string, type: 'skill' | 'theme', confirmed?: boolean) => Promise<any>;
  // Favorites
  setFavorite: (id: string, favorited: boolean) => Promise<void>;
  favoriteTheme: (slug: string, favorited: boolean) => Promise<void>;
  // Refresh data
  refresh: () => Promise<void>;
  // Publish a user-created skill to the community marketplace via PR
  publishSkill: (id: string) => Promise<{ prUrl: string }>;
  /** Start the first fetch if none has run, for data wanted before a consumer mounts. */
  ensureLoaded: () => void;
  /** For the Library, which may open after skills were installed with no one telling the window. */
  rereadInstalled: () => void;
}

type MarketplaceContextValue = MarketplaceState & MarketplaceActions;

// ── Context ──────────────────────────────────────────────────────────────────

const MarketplaceContext = createContext<MarketplaceContextValue | null>(null);

/**
 * @param demand Whether mounting counts as a reason to load. A component mounted while hidden
 *   (the / drawer) passes its `open` flag, or the fetches fire at launch.
 */
export function useMarketplace(demand: boolean = true): MarketplaceContextValue {
  const ctx = useContext(MarketplaceContext);
  if (!ctx) throw new Error('useMarketplace must be used within MarketplaceProvider');
  const { ensureLoaded } = ctx;
  useEffect(() => { if (demand) ensureLoaded(); }, [demand, ensureLoaded]);
  return ctx;
}

// ── Provider ─────────────────────────────────────────────────────────────────

// The one spelling of the install-progress key, for writer and readers. InstallingFooterStrip
// splits on the `skill:` / `theme:` prefix to find the display name.
export function installTrackingKey(kind: 'skill' | 'theme', idOrSlug: string): string {
  return `${kind}:${idOrSlug}`;
}

/** The three mutations that share one install-progress key. */
export type InstallOp = 'install' | 'uninstall' | 'update';
/** A recent failure for a key: which operation failed, in its own words. */
/** `part`: what an install asked for (a part's name, or '*' for the rest), so "Try again" repeats it. */
export type InstallFailure = { op: InstallOp; message: string; at: number; part?: string };

/**
 * The failure a mutation channel answered, or null. Install/uninstall resolve
 * { status: 'failed' }, update and bundled uninstall { ok: false }: none of them throws.
 */
function answeredFailure(res: unknown): string | null {
  const r = res as { status?: unknown; ok?: unknown; error?: unknown } | null | undefined;
  if (!r || (r.status !== 'failed' && r.ok !== false)) return null;
  return typeof r.error === 'string' && r.error ? r.error : 'no reason was given';
}

/** Built-in themes as catalog rows, so the Library and Marketplace list them. Cached per theme
 *  object so each keeps one row and the cards' memo holds. */
const builtinRowCache = new WeakMap<LoadedTheme, ThemeRegistryEntryWithStatus>();
function builtinThemeEntry(t: LoadedTheme): ThemeRegistryEntryWithStatus {
  const cached = builtinRowCache.get(t);
  if (cached) return cached;
  const tk = t.tokens;
  const row: ThemeRegistryEntryWithStatus = {
    slug: t.slug,
    name: t.name,
    author: 'YouCoded',
    dark: !!t.dark,
    preview: themePreviewSrc(t) ?? undefined,
    previewTokens: {
      canvas: tk.canvas, panel: tk.panel, accent: tk.accent, 'on-accent': tk['on-accent'],
      fg: tk.fg, 'fg-muted': tk['fg-muted'], edge: tk.edge,
    },
    source: 'youcoded-core',
    features: t.background?.type === 'image' ? ['wallpaper'] : [],
    manifestUrl: '',
    installed: true,
    isBuiltin: true,
  };
  builtinRowCache.set(t, row);
  return row;
}

export function MarketplaceProvider({ children }: { children: React.ReactNode }) {
  const [skillEntries, setSkillEntries] = useState<SkillEntry[]>([]);
  const [themeEntries, setThemeEntries] = useState<ThemeRegistryEntryWithStatus[]>([]);
  const [featured, setFeatured] = useState<FeaturedData>({ hero: [], rails: [] });
  const [packages, setPackages] = useState<Record<string, PackageInfo>>({});
  const [themeFavorites, setThemeFavoritesState] = useState<string[]>([]);
  // True once the theme list has answered (or failed) at least once — the theme cards
  // use it to tell "no library picture yet" from "this theme has none".
  const [themesListed, setThemesListed] = useState(false);
  const [installingIds, setInstallingIds] = useState<Set<string>>(() => new Set());
  const [installOps, setInstallOps] = useState<Map<string, InstallOp>>(() => new Map());
  const [installError, setInstallError] = useState<Map<string, InstallFailure>>(() => new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Guard against stale fetchAll responses when rapid install/uninstall triggers concurrent fetches
  const fetchGeneration = useRef(0);

  // Reload themes right after install/uninstall/update: the file watcher is ~200ms late, and
  // "Apply theme" before it would revert to the default theme.
  const { reloadUserThemes, allThemes } = useTheme();
  // The catalog plus built-ins, built-ins last so downloadable themes lead. A catalog row sharing
  // a built-in slug is dropped (applying it picks the built-in). `?? []` for tests.
  // Hidden makers' items leave every list except what is installed.
  const hiddenMakers = useHiddenMakers();
  const themeEntriesWithBuiltins = useMemo(() => {
    const builtins = (allThemes ?? []).filter(t => t.source === 'youcoded-core').map(builtinThemeEntry);
    const builtinSlugs = new Set(builtins.map(b => b.slug));
    const listed = themeEntries.filter(t => !builtinSlugs.has(t.slug) && (t.installed || !isHiddenMaker(t.author, hiddenMakers)))
      .map(t => (t.preview?.startsWith('theme-asset://') ? { ...t, preview: loadableThemeAddress(t.preview) } : t)); // an installed theme's own picture
    return [...listed, ...builtins];
  }, [themeEntries, allThemes, hiddenMakers]);
  const visibleSkillEntries = useMemo(
    // Also left out: listings that can be neither installed nor looked at (no source named).
    () => skillEntries.filter(e => !!packages[e.id] || (
      !((e.sourceType as string) === 'mcp-registry' && !e.repoUrl) && !(hiddenMakers.length > 0 && isHiddenMaker(e.author, hiddenMakers)))),
    [skillEntries, packages, hiddenMakers],
  );
  // SkillContext owns the installed list and favourites. Each mutator awaits refreshInstalled()
  // before clearing its progress key, or the card flashes Install → Installed.
  const {
    installed: installedSkills,
    favorites,
    setFavorite: setSkillFavorite,
    refreshInstalled: refreshDrawerSkills,
    rereadInstalled,
    loading: skillsLoading,
    loadError: skillsLoadError,
    retryLoad: retrySkillsLoad,
  } = useSkills();
  // fetchAll runs once, on the first consumer.
  const demanded = useRef(false);

  // The theme list is non-blocking; its failure is kept so the Themes tab does not claim no
  // themes are installed.
  const [themesError, setThemesError] = useState<string | null>(null);
  // Why the installed-packages map (the source of every Update badge) could not be read, or null.
  const [packagesError, setPackagesError] = useState<string | null>(null);

  // Fetch all marketplace data in parallel — on first demand, and after every mutation.
  const fetchAll = useCallback(async () => {
    const gen = ++fetchGeneration.current;
    setLoading(true);
    setError(null);
    try {
      // packages map included so update detection works on first load
      const marketplaceApi = window.claude.marketplace;
      // featured is additive: fall back to empty on an older app or a failed call.
      const featuredCall =
        (window.claude.skills as any).getFeatured?.().catch(() => ({ hero: [], rails: [] }))
          ?? Promise.resolve({ hero: [], rails: [] });
      const [
        marketplaceSkills,
        themes,
        themeFavs,
        pkgs,
        feat,
      ] = await Promise.all([
        window.claude.skills.listMarketplace(),
        // Each theme read lands as it answers: the Appearance panel's cards need only these and must
        // not wait for the whole batch.
        claude().theme.marketplace.list()
          .then((list: unknown) => {
            if (gen === fetchGeneration.current) {
              setThemesError(null);
              if (Array.isArray(list)) setThemeEntries(list as ThemeRegistryEntryWithStatus[]);
              setThemesListed(true);
            }
            return list;
          })
          .catch((err: any) => {
            if (gen === fetchGeneration.current) {
              setThemesError(err?.message || 'the theme list could not be read');
              setThemesListed(true);
            }
            return [];
          }),
        claude().appearance.getFavoriteThemes()
          .then((favs: unknown) => {
            if (gen === fetchGeneration.current && Array.isArray(favs)) setThemeFavoritesState(favs as string[]);
            return favs;
          })
          .catch(() => []),
        // A failed read keeps the known packages and is reported: {} would hide every Update badge.
        marketplaceApi?.getPackages?.()
          .then((p: unknown) => { if (gen === fetchGeneration.current) setPackagesError(null); return p; })
          .catch((err: any) => {
            if (gen === fetchGeneration.current) setPackagesError(err?.message || 'the update check did not answer');
            return PACKAGES_UNREAD;
          }) ?? Promise.resolve({}),
        featuredCall,
      ]);

      // Discard stale response — a newer fetchAll was triggered while we were awaiting
      if (gen !== fetchGeneration.current) return;

      // Drop deprecated entries (plugins that no longer exist) and integrationOnly ones (shown in
      // the Integrations tile).
      // Guard on shape: an unsupported remote channel resolves a truthy object that breaks iteration.
      const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

      setSkillEntries(
        arr<any>(marketplaceSkills).filter((e: any) => !e.deprecated && !e.integrationOnly),
      );
      setThemeEntries(arr(themes));
      setThemeFavoritesState(arr(themeFavs));
      if (pkgs !== PACKAGES_UNREAD) setPackages((pkgs as Record<string, PackageInfo>) || {});
      setFeatured((feat && typeof feat === 'object') ? feat : { hero: [], rails: [] });
      void refreshUpdates(true); // the counts follow whatever this load saw
      loadedAt.current = Date.now();
    } catch (err: any) {
      if (gen !== fetchGeneration.current) return;
      setError(err?.message || 'The marketplace couldn’t be loaded.');
    } finally {
      if (gen === fetchGeneration.current) setLoading(false);
    }
  }, []);

  // An open app looks again when its window comes back, at most hourly.
  const loadedAt = useRef(0);
  useEffect(() => {
    const onFocus = () => { if (demanded.current && Date.now() - loadedAt.current > 60 * 60 * 1000) void fetchAll(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [fetchAll]);

  const ensureLoaded = useCallback(() => {
    if (demanded.current) return;
    demanded.current = true;
    void fetchAll();
  }, [fetchAll]);

  // After a remote reconnect, ask again only if the last load failed (not for lists the computer
  // does not offer remotely: `remote-unsupported:`).
  const lastLoadFailed = useRef(false);
  lastLoadFailed.current = !!error || (!!themesError && !/^remote-unsupported:/.test(themesError));
  useOnRemoteReconnect(() => {
    if (demanded.current && lastLoadFailed.current) void fetchAll();
  });

  // Retry covers both lists: the marketplace's and SkillContext's installed one.
  const refresh = useCallback(async () => {
    if (skillsLoadError) retrySkillsLoad();
    await fetchAll();
  }, [fetchAll, skillsLoadError, retrySkillsLoad]);

  // ── Actions ──────────────────────────────────────────────────────────────

  // Install tracking. Keys come from installTrackingKey. Cleared in `finally` after fetchAll(),
  // or the card flashes Install → Installed. The operation is kept so the footer can name it.
  const markInstalling = useCallback((key: string, op: InstallOp) => {
    setInstallingIds(prev => { const n = new Set(prev); n.add(key); return n; });
    setInstallOps(prev => { const n = new Map(prev); n.set(key, op); return n; });
    // A new attempt on the item replaces its old failure.
    setInstallError(prev => { if (!prev.has(key)) return prev; const n = new Map(prev); n.delete(key); return n; });
  }, []);
  const clearInstalling = useCallback((key: string) => {
    setInstallingIds(prev => { const n = new Set(prev); n.delete(key); return n; });
    setInstallOps(prev => { const n = new Map(prev); n.delete(key); return n; });
  }, []);
  // A failure stays until retried, superseded, dismissed or its page closed: it is the only
  // explanation the person gets.
  const recordInstallError = useCallback((key: string, op: InstallOp, message: string, part?: string) => {
    setInstallError(prev => { const n = new Map(prev); n.set(key, { op, message, at: Date.now(), ...(part ? { part } : {}) }); return n; });
  }, []);
  const dismissInstallError = useCallback((key: string) => {
    setInstallError(prev => { if (!prev.has(key)) return prev; const n = new Map(prev); n.delete(key); return n; });
  }, []);

  // Every mutation below: read the ANSWER (these channels mostly resolve their failures), and
  // refresh AFTER the mutation's own try, or a failed refresh reads as a failed install.
  const installSkill = useCallback(async (id: string, part?: string) => {
    const key = installTrackingKey('skill', id);
    markInstalling(key, 'install');
    try {
      const failure = answeredFailure(await (part ? window.claude.skills.install(id, part) : window.claude.skills.install(id)));
      if (failure) throw new Error(failure);
      // Install telemetry: only when signed in, and never fails the install.
      try {
        const signedIn = await claude().account.signedIn();
        if (signedIn) {
          const res = await claude().marketplaceApi.install(id);
          if (!res.ok) console.warn("[marketplace] install telemetry failed:", res.status, res.message);
        }
      } catch (err) {
        console.warn("[marketplace] install telemetry threw (non-fatal):", err);
      }
    } catch (err: any) {
      recordInstallError(key, 'install', err?.message || '', part);
      clearInstalling(key);
      throw err;
    }
    try {
      await fetchAll(); // refresh before clearing the installing flag
      await refreshDrawerSkills();
    } catch (err) {
      console.warn('[marketplace] refresh after install failed:', err);
    } finally {
      clearInstalling(key);
    }
  }, [fetchAll, refreshDrawerSkills, markInstalling, clearInstalling, recordInstallError]);

  const uninstallSkill = useCallback(async (id: string) => {
    const key = installTrackingKey('skill', id);
    markInstalling(key, 'uninstall');
    try {
      // A bundled plugin is refused with the code 'bundled', not a reason.
      const failure = answeredFailure(await window.claude.skills.uninstall(id));
      if (failure) throw new Error(failure === 'bundled' ? 'it comes with YouCoded and cannot be removed' : failure);
    } catch (err: any) {
      recordInstallError(key, 'uninstall', err?.message || '');
      clearInstalling(key);
      throw err;
    }
    try {
      await fetchAll();
      await refreshDrawerSkills();
    } catch (err) {
      console.warn('[marketplace] refresh after uninstall failed:', err);
    } finally {
      clearInstalling(key);
    }
  }, [fetchAll, refreshDrawerSkills, markInstalling, clearInstalling, recordInstallError]);

  const installTheme = useCallback(async (slug: string) => {
    const key = installTrackingKey('theme', slug);
    markInstalling(key, 'install');
    try {
      // A theme install resolves { status: 'failed' }: stop, so it is neither counted nor favorited.
      const failure = answeredFailure(await claude().theme.marketplace.install(slug));
      if (failure) throw new Error(failure);
      // Count the theme install as `theme:<slug>`. Same rules as the skill path.
      try {
        const signedIn = await claude().account.signedIn();
        if (signedIn) {
          const stat = await claude().marketplaceApi.install(`theme:${slug}`);
          if (!stat.ok) console.warn("[marketplace] theme install telemetry failed:", stat.status, stat.message);
        }
      } catch (err) {
        console.warn("[marketplace] theme install telemetry threw (non-fatal):", err);
      }
      // Auto-favorite on install (mirrors skills)
      try { await claude().appearance.favoriteTheme(slug, true); } catch {}
    } catch (err: any) {
      recordInstallError(key, 'install', err?.message || '');
      clearInstalling(key);
      throw err;
    }
    try {
      // Reload themes before fetchAll enables "Apply theme" (see above).
      await reloadUserThemes();
      await fetchAll();
      await refreshDrawerSkills();
    } catch (err) {
      console.warn('[marketplace] refresh after theme install failed:', err);
    } finally {
      clearInstalling(key);
    }
  }, [fetchAll, reloadUserThemes, refreshDrawerSkills, markInstalling, clearInstalling, recordInstallError]);

  const uninstallTheme = useCallback(async (slug: string) => {
    const key = installTrackingKey('theme', slug);
    markInstalling(key, 'uninstall');
    try {
      const failure = answeredFailure(await claude().theme.marketplace.uninstall(slug));
      if (failure) throw new Error(failure);
    } catch (err: any) {
      recordInstallError(key, 'uninstall', err?.message || '');
      clearInstalling(key);
      throw err;
    }
    try {
      // Same as install: the theme fallback must see the slug is gone.
      await reloadUserThemes();
      await fetchAll();
      await refreshDrawerSkills();
    } catch (err) {
      console.warn('[marketplace] refresh after theme uninstall failed:', err);
    } finally {
      clearInstalling(key);
    }
  }, [fetchAll, reloadUserThemes, refreshDrawerSkills, markInstalling, clearInstalling, recordInstallError]);

  // Re-downloads over the same install path; ~/.claude/youcoded-config/<id>.json is untouched.
  const update = useCallback(async (id: string, type: 'skill' | 'theme', confirmed?: boolean) => {
    const key = installTrackingKey(type, id);
    markInstalling(key, 'update');
    let result: any;
    try {
      result = type === 'theme'
        ? await (confirmed ? claude().theme.marketplace.update(id, true) : claude().theme.marketplace.update(id))
        : await (confirmed ? window.claude.skills.update(id, true) : window.claude.skills.update(id));
      // A question, not a failure: nothing was touched.
      if (result?.needsOk) { clearInstalling(key); return result; }
      // Rejecting hands UpdateButton the reason to show.
      const failure = answeredFailure(result);
      if (failure) throw new Error(failure);
    } catch (err: any) {
      recordInstallError(key, 'update', err?.message || '');
      clearInstalling(key);
      throw err;
    }
    try {
      // The theme's files changed on disk: reload.
      if (type === 'theme') await reloadUserThemes();
      await fetchAll();
      await refreshDrawerSkills(); // a plugin update can change the skill manifest
    } catch (err) {
      console.warn('[marketplace] refresh after update failed:', err);
    } finally {
      clearInstalling(key);
    }
    return result;
  }, [fetchAll, reloadUserThemes, refreshDrawerSkills, markInstalling, clearInstalling, recordInstallError]);

  const setFavorite = setSkillFavorite;

  const favoriteTheme = useCallback(async (slug: string, favorited: boolean) => {
    await claude().appearance.favoriteTheme(slug, favorited);
    // Optimistic; main's broadcast reconciles.
    setThemeFavoritesState(prev =>
      favorited ? [...new Set([...prev, slug])] : prev.filter(s => s !== slug)
    );
  }, []);

  // Forks the marketplace repo and opens a PR with `gh`.
  const publishSkill = useCallback(async (id: string) => {
    const result = await window.claude.skills.publish(id);
    return result;
  }, []);

  // Plugins follow hasUpdate (shared); themes compare version and file list, under "theme:<slug>".
  const updateAvailable = useMemo<Record<string, boolean>>(() => {
    const result: Record<string, boolean> = {};
    for (const entry of skillEntries) {
      const pkg = packages[entry.id];
      if (!pkg) continue; // not installed via marketplace
      // Built-in plugins only move with an app update, and a turned-off one is refused: no badge the button
      // could not honour (skill-provider listUpdates leaves out the same ones).
      if (isBundledPlugin(entry.id) || entry.blocked || pkg.turnedOff) continue;
      if (hasUpdate(entry, pkg)) result[entry.id] = true;
    }
    for (const theme of themeEntries) {
      const pkg = packages[`theme:${theme.slug}`];
      if (!pkg) continue;
      // Also flag changed theme files without a version bump; only installs that recorded a stamp.
      if (isNewerVersion(pkg.version, theme.version)
        || themeFilesChanged(pkg.themeFingerprint, themeFingerprint(theme))) {
        result[theme.slug] = true;
      }
    }
    return result;
  }, [skillEntries, themeEntries, packages]);

  // Another window toggled a theme favorite: the payload is only a signal, so refetch.
  useEffect(() => {
    const onSync = window.claude?.appearance?.onSync;
    if (typeof onSync !== 'function') return;
    const unsub = onSync(async (prefs: any) => {
      // Before the first demand there is nothing to keep in sync.
      if (prefs?.themeFavoritesChanged && demanded.current) {
        try {
          const favs = await window.claude.appearance.getFavoriteThemes();
          setThemeFavoritesState(favs || []);
        } catch { /* best-effort refresh */ }
      }
    });
    return () => { try { unsub?.(); } catch {} };
  }, []);

  useSettingsArrived(['starredThemes'], () => {
    if (!demanded.current) return;
    void window.claude.appearance?.getFavoriteThemes?.().then((favs: string[]) => setThemeFavoritesState(favs || [])).catch(() => { /* benign: best-effort refresh */ });
  });

  // The theme watcher fired: refetch so user theme changes show.
  useEffect(() => {
    const onReload = window.claude?.theme?.onReload;
    if (typeof onReload !== 'function') return;
    const unsub = onReload(() => {
      if (demanded.current) fetchAll();
    });
    return () => { try { unsub?.(); } catch {} };
  }, [fetchAll]);

  // ── Memoized value ───────────────────────────────────────────────────────

  const value = useMemo<MarketplaceContextValue>(() => ({
    skillEntries: visibleSkillEntries,
    themeEntries: themeEntriesWithBuiltins,
    featured,
    packages,
    updateAvailable,
    installedSkills,
    favorites,
    themeFavorites,
    themesListed,
    installingIds,
    installOps,
    installError,
    dismissInstallError,
    // The installed list comes from SkillContext, so its load state folds in here.
    loading: loading || skillsLoading,
    error: error ?? skillsLoadError,
    registryError: error,
    themesError,
    packagesError,
    installSkill,
    uninstallSkill,
    installTheme,
    uninstallTheme,
    update,
    setFavorite,
    favoriteTheme,
    refresh,
    publishSkill,
    ensureLoaded,
    rereadInstalled,
  }), [
    visibleSkillEntries, themeEntriesWithBuiltins, featured, packages, updateAvailable, installedSkills,
    favorites, themeFavorites, themesListed, installingIds, installOps, installError, dismissInstallError, loading, skillsLoading,
    error, skillsLoadError, themesError, packagesError,
    installSkill, uninstallSkill, installTheme, uninstallTheme, update,
    setFavorite, favoriteTheme, refresh, publishSkill, ensureLoaded, rereadInstalled,
  ]);

  return (
    <MarketplaceContext.Provider value={value}>
      {children}
    </MarketplaceContext.Provider>
  );
}
