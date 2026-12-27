import { workbenchReducedEffects } from '../workbench-mode';
import { meetSharedSettings, takeSharedSettings } from './shared-settings';
import { onSettingsArrived } from './settings-arrived';
import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';

import { validateTheme } from '../themes/theme-validator';
import { applyThemeToDom, applyThemeFont, buildBackgroundStyle, buildPatternStyle } from '../themes/theme-engine';
import { getCapabilities, isRemoteMode } from '../platform';
import type { ThemeDefinition, LoadedTheme } from '../themes/theme-types';
import { bumpAssetVersion, resolveAllAssetPaths } from '../themes/theme-asset-resolver';
import { defaultCycleFor, defaultThemeFor, guessThemeDefault, parseThemeDefault, THEME_DEFAULT_MIRROR_KEY, type ThemeDefaultKind } from '../../shared/theme-default';
import { applyLookOverrides, parseLookOverrides, PAGES_SOLID_ATTR, type LookOverrides } from '../themes/look-overrides';
import { clampDrawerWidth, applyDrawerWidthVar, DRAWER_WIDTH_KEY, DEFAULT_DRAWER_WIDTH,
         applyGameWidthVar, GAME_WIDTH_KEY, DEFAULT_GAME_WIDTH, gameWidthForOpen } from './drawer-width';

import lightJson from '../themes/builtin/light.json';
import darkJson from '../themes/builtin/dark.json';
import midnightJson from '../themes/builtin/midnight.json';
import cremeJson from '../themes/builtin/creme.json';
import youcodedJson from '../themes/builtin/youcoded.json';
import youcodedNightJson from '../themes/builtin/youcoded-night.json';
import youcodedWall from '../themes/builtin/assets/youcoded-wallpaper.webp';
import youcodedWallTerminal from '../themes/builtin/assets/youcoded-wallpaper-terminal.webp';
import youcodedNightWall from '../themes/builtin/assets/youcoded-night-wallpaper.webp';
import youcodedNightWallTerminal from '../themes/builtin/assets/youcoded-night-wallpaper-terminal.webp';

import ycRig from '../themes/builtin/assets/youcoded-mascot-rig.svg?raw';
import ycIdle from '../themes/builtin/assets/youcoded-mascot-idle.svg?raw';
import ycWelcome from '../themes/builtin/assets/youcoded-mascot-welcome.svg?raw';
import ycCurious from '../themes/builtin/assets/youcoded-mascot-inquisitive.svg?raw';
import ycShocked from '../themes/builtin/assets/youcoded-mascot-shocked.svg?raw';
import ycnRig from '../themes/builtin/assets/youcoded-night-mascot-rig.svg?raw';
import ycnIdle from '../themes/builtin/assets/youcoded-night-mascot-idle.svg?raw';
import ycnWelcome from '../themes/builtin/assets/youcoded-night-mascot-welcome.svg?raw';
import ycnCurious from '../themes/builtin/assets/youcoded-night-mascot-inquisitive.svg?raw';
import ycnShocked from '../themes/builtin/assets/youcoded-night-mascot-shocked.svg?raw';

// data: URLs because MascotRig fetch()es the rig, and a bundled file:// URL is not
// fetchable in the packaged app or on Android.
const svgData = (raw: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(raw)}`;

/** Built-in art goes in here: the asset resolver only rewrites community `assets/` paths. */
function withWallpaper(json: unknown, value: string, terminal: string, buddy: [string, string, string, string, string]): LoadedTheme {
  const t = json as ThemeDefinition;
  return {
    ...t,
    background: { ...t.background!, value, 'terminal-value': terminal },
    // Drawn by the workspace's scripts/brand/glass-buddy.py from the default rig's skeleton.
    mascot: lazyMascot(buddy),
    source: 'youcoded-core',
  };
}

/** The five poses as data: URLs, built on first read: encoding them all at import cost every
 *  window. Cached, so later reads return the same plain string. */
function lazyMascot(buddy: [string, string, string, string, string]): NonNullable<LoadedTheme['mascot']> {
  const out = {} as Record<string, string>;
  (['rig', 'idle', 'welcome', 'inquisitive', 'shocked'] as const).forEach((pose, i) => {
    let url: string | undefined;
    Object.defineProperty(out, pose, { enumerable: true, configurable: true, get: () => (url ??= svgData(buddy[i])) });
  });
  return out as NonNullable<LoadedTheme['mascot']>;
}
import { themeIconSet, type ThemeIconSet } from '../../shared/theme-icons';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { plainMessage } from '../utils/ipc-error';

const BUILTIN_THEMES: LoadedTheme[] = [
  { ...(lightJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  { ...(darkJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  { ...(midnightJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  { ...(cremeJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  // The YouCoded pair's walls come from the workspace's scripts/brand/theme-walls.html.
  withWallpaper(youcodedJson, youcodedWall, youcodedWallTerminal, [ycRig, ycIdle, ycWelcome, ycCurious, ycShocked]),
  withWallpaper(youcodedNightJson, youcodedNightWall, youcodedNightWallTerminal, [ycnRig, ycnIdle, ycnWelcome, ycnCurious, ycnShocked]),
];

const DEFAULT_FONT_FAMILY = "'Cascadia Mono', 'Cascadia Code', 'Fira Code', monospace";

const STORAGE_KEY = 'youcoded-theme';
const CYCLE_KEY = 'youcoded-theme-cycle';
const REDUCED_EFFECTS_KEY = 'youcoded-reduced-effects';
// Stored as '0' only when off; absent = on.
const PAGES_SEE_THROUGH_KEY = 'youcoded-pages-see-through';
const SHOW_TIMESTAMPS_KEY = 'youcoded-show-timestamps';
const SHOW_TURN_METADATA_KEY = 'youcoded-show-turn-metadata';
// Show deleted artifacts (explicit deletes and files missing from disk). Default off.
const SHOW_DELETED_ARTIFACTS_KEY = 'youcoded-show-deleted-artifacts';
// Context pill: 'percent' (default) or "used / window" tokens; same colour bands.
const CONTEXT_DISPLAY_KEY = 'youcoded-context-display';
// Global look overrides.
const LOOK_OVERRIDES_KEY = 'youcoded-look-overrides';
// New installs get the YouCoded pair by the computer's light/dark setting; older installs
// stay on Midnight (shared/theme-default.ts).
function prefersDark(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}
function safeStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
/** Context default only; the provider works out the install's own. */
const DEFAULT_THEME = defaultThemeFor('youcoded', prefersDark());
const DEFAULT_CYCLE = defaultCycleFor('youcoded');

/** '45% Remaining' or '35.2k / 64k'. */
export type ContextDisplay = 'percent' | 'tokens';
/** Anything but 'tokens' reads as 'percent'. */
export function parseContextDisplay(raw: string | null | undefined): ContextDisplay {
  return raw === 'tokens' ? 'tokens' : 'percent';
}

/** Live preview slug for /theme-builder: switches on write, reverts on delete. */
const PREVIEW_SLUG = '_preview';
// Set when another theme is picked while a preview folder exists, so an abandoned build stops taking over each
// launch. The preview's next change clears it.
const PREVIEW_DISMISSED_KEY = 'youcoded-preview-dismissed';

// A preview shows only where its theme is being built: the computer's own window, or a phone or browser
// that sent the build from here. The preview folder lives on the computer and every screen hears of it.
const BUILDING_HERE_KEY = 'youcoded-theme-build-here';
/** Call with any command or message this screen sends. */
export function noteThemeBuild(sent: string): void {
  // The command drawer and chips send the plugin-qualified name.
  if (!/^\s*\/(?:[\w-]+:)?theme-builder(?![\w-])/i.test(sent)) return;
  try { sessionStorage.setItem(BUILDING_HERE_KEY, '1'); } catch { /* benign: this screen just keeps its own theme */ }
}
function previewShowsHere(): boolean {
  if (!isRemoteMode()) return true;
  try { return sessionStorage.getItem(BUILDING_HERE_KEY) === '1'; } catch { return false; }
}

interface ThemeContextValue {
  theme: string;
  setTheme: (slug: string) => void;
  cycleTheme: () => void;
  /** A theme preview is on screen and has not been answered with Keep. */
  previewing: boolean;
  keepPreview: () => void;
  undoPreview: () => void;
  cycleList: string[];
  setCycleList: (list: string[]) => void;
  font: string;
  reducedEffects: boolean;
  setReducedEffects: (v: boolean) => void;
  /** Theme wallpaper shows through pages and Office (default on; floating styles only). */
  pagesSeeThrough: boolean;
  setPagesSeeThrough: (v: boolean) => void;
  /** Bumped one render after the DOM has the theme: key on this to read it back from there. */
  themeApplied: number;
  showTimestamps: boolean;
  setShowTimestamps: (v: boolean) => void;
  showTurnMetadata: boolean;
  setShowTurnMetadata: (v: boolean) => void;
  showDeletedArtifacts: boolean;
  setShowDeletedArtifacts: (v: boolean) => void;
  contextDisplay: ContextDisplay;
  setContextDisplay: (v: ContextDisplay) => void;
  /** Committed value; a live drag previews via the <html> CSS var. */
  drawerWidth: number;
  setDrawerWidth: (px: number) => void;
  /** Back to the default and forget the stored pref. */
  resetDrawerWidth: () => void;
  /** Separate from drawerWidth: resizing a board must not move the drawer. */
  gamePaneWidth: number;
  setGamePaneWidth: (px: number) => void;
  /** Also hands control back to per-game defaults. */
  resetGamePaneWidth: () => void;
  /** A game's default width, only while the user has never resized; not persisted. */
  applyGameDefaultWidth: (px: number) => void;
  allThemes: LoadedTheme[];
  activeTheme: LoadedTheme;
  bgStyle: Record<string, string> | null;
  patternStyle: Record<string, string> | null;
  /** Laid over every theme; an absent field is "Theme's choice". */
  lookOverrides: LookOverrides;
  /** Replaces the whole set; delete a field to hand it back to the theme. */
  setLookOverrides: (next: LookOverrides) => void;
  /** Re-read user themes from disk after install/uninstall. */
  reloadUserThemes: () => Promise<void>;
  /** Installed themes whose file could not be read or checked, so no picker can show them. */
  unreadableThemes: UnreadableTheme[];
}

export interface UnreadableTheme { slug: string; name: string; reason: string }

const ThemeContext = createContext<ThemeContextValue>({
  theme: DEFAULT_THEME, setTheme: () => {}, cycleTheme: () => {},
  previewing: false, keepPreview: () => {}, undoPreview: () => {},
  cycleList: DEFAULT_CYCLE, setCycleList: () => {},
  font: DEFAULT_FONT_FAMILY,
  reducedEffects: false, setReducedEffects: () => {},
  pagesSeeThrough: true, setPagesSeeThrough: () => {},
  themeApplied: 0,
  showTimestamps: true, setShowTimestamps: () => {},
  showTurnMetadata: false, setShowTurnMetadata: () => {},
  showDeletedArtifacts: false, setShowDeletedArtifacts: () => {},
  contextDisplay: 'percent', setContextDisplay: () => {},
  drawerWidth: DEFAULT_DRAWER_WIDTH, setDrawerWidth: () => {}, resetDrawerWidth: () => {},
  gamePaneWidth: DEFAULT_GAME_WIDTH, setGamePaneWidth: () => {}, resetGamePaneWidth: () => {},
  applyGameDefaultWidth: () => {},
  allThemes: BUILTIN_THEMES, activeTheme: BUILTIN_THEMES[0], bgStyle: null, patternStyle: null,
  lookOverrides: {}, setLookOverrides: () => {},
  reloadUserThemes: async () => {},
  unreadableThemes: [],
});

/** The theme's own name, when its file at least parses. */
function manifestName(raw: string | undefined): string | null {
  try {
    const name = (JSON.parse(raw ?? '') as { name?: unknown }).name;
    return typeof name === 'string' && name ? name : null;
  } catch {
    return null; // benign: the caller falls back to the folder name
  }
}

function getStored(key: string, fallback: string): string {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function getStoredJSON<T>(key: string, fallback: T): T {
  try { const s = localStorage.getItem(key); return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}

/** Fire-and-forget write of appearance prefs, plus a broadcast to peer windows. */
function persistAppearance(prefs: Record<string, any>) {
  writeAppearance(prefs);
  broadcastAppearance(prefs);
}
function writeAppearance(prefs: Record<string, any>) {
  try { (window as any).claude?.appearance?.set(prefs); } catch {}
}
function broadcastAppearance(prefs: Record<string, any>) {
  try { (window as any).claude?.appearance?.broadcast?.(prefs); } catch {}
}

/** At most how often a Look-slider drag is written to disk (trailing). */
export const LOOK_PERSIST_MS = 300;

function applyFont(font: string) {
  document.documentElement.style.setProperty('--font-sans', font);
  document.documentElement.style.setProperty('--font-mono', font);
}

// highlight.js sheets load on demand, so the entry bundle carries neither.
const hljsCss: { dark?: string; light?: string } = {};
async function loadHighlightCss(dark: boolean): Promise<string> {
  const key = dark ? 'dark' : 'light';
  if (hljsCss[key] === undefined) {
    const mod = dark
      // @ts-ignore — Vite inline CSS import
      ? await import('highlight.js/styles/github-dark.css?inline')
      // @ts-ignore — Vite inline CSS import
      : await import('highlight.js/styles/github.css?inline');
    hljsCss[key] = mod.default as string;
  }
  return hljsCss[key]!;
}

// Then fetch the other polarity when idle, so the first switch over remote access doesn't
// show the wrong code colours.
const PRELOAD_FALLBACK_MS = 1500;
let preloadScheduled = false;
function preloadOtherHighlightCss(dark: boolean) {
  if (preloadScheduled) return;
  preloadScheduled = true;
  const run = () => { void loadHighlightCss(!dark).catch(() => { preloadScheduled = false; }); };
  const ric = (globalThis as any).requestIdleCallback as ((cb: () => void, o?: { timeout: number }) => void) | undefined;
  if (typeof ric === 'function') ric(run, { timeout: 5000 });
  else setTimeout(run, PRELOAD_FALLBACK_MS);
}

// A slower earlier load must not land over a later one.
let highlightWanted: boolean | null = null;
function applyHighlightTheme(dark: boolean) {
  highlightWanted = dark;
  void loadHighlightCss(dark).then((css) => {
    if (highlightWanted !== dark) return;
    const id = 'hljs-theme';
    let el = document.getElementById(id) as HTMLStyleElement | null;
    if (!el) { el = document.createElement('style'); el.id = id; document.head.appendChild(el); }
    if (el.textContent !== css) el.textContent = css;
    preloadOtherHighlightCss(dark);
  });
}

const APPEARANCE_ROWS = [
  'theme', 'themeCycle', 'lookOverrides', 'pagesSeeThrough', 'themeSync', 'showTimestamps', 'showTurnMetadata', 'showDeletedArtifacts', 'contextDisplay',
  'statusbarWidgets', 'closePromptOff', 'showHiddenFiles', 'fileView', 'modelFavorites', 'hiddenMakers',
] as const;

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Starts as a guess; the host's recorded answer replaces it in loadAppearance.
  const [defaultKind, setDefaultKind] = useState<ThemeDefaultKind>(() => guessThemeDefault(safeStorage()));
  const installDefault = defaultThemeFor(defaultKind, prefersDark());
  const installDefaultRef = useRef(installDefault);
  installDefaultRef.current = installDefault;
  const [activeSlug, setActiveSlug] = useState(() => getStored(STORAGE_KEY, installDefault));
  const [cycleList, setCycleListState] = useState<string[]>(() => getStoredJSON(CYCLE_KEY, defaultCycleFor(defaultKind)));
  const [font, setFontState] = useState(DEFAULT_FONT_FAMILY);
  // workbenchReducedEffects: `?reduced=1`, workbench only.
  const [reducedEffects, setReducedEffectsState] = useState(() => getStored(REDUCED_EFFECTS_KEY, '') === '1' || workbenchReducedEffects());
  const [pagesSeeThrough, setPagesSeeThroughState] = useState(() => getStored(PAGES_SEE_THROUGH_KEY, '1') !== '0');
  const [themeApplied, setThemeApplied] = useState(0);
  const [showTimestamps, setShowTimestampsState] = useState(() => getStored(SHOW_TIMESTAMPS_KEY, '1') !== '0');
  // Per-turn metadata strip, off by default.
  const [showTurnMetadata, setShowTurnMetadataState] = useState(() => getStored(SHOW_TURN_METADATA_KEY, '') === '1');
  const [showDeletedArtifacts, setShowDeletedArtifactsState] = useState(() => getStored(SHOW_DELETED_ARTIFACTS_KEY, '') === '1');
  const [contextDisplay, setContextDisplayState] = useState<ContextDisplay>(() => parseContextDisplay(getStored(CONTEXT_DISPLAY_KEY, 'percent')));
  // Clamped at load: a width saved on a big monitor must not overflow a smaller window.
  const [drawerWidth, setDrawerWidthState] = useState(() =>
    clampDrawerWidth(parseInt(getStored(DRAWER_WIDTH_KEY, String(DEFAULT_DRAWER_WIDTH)), 10), window.innerWidth));

  const setDrawerWidth = (px: number) => {
    const clamped = clampDrawerWidth(px, window.innerWidth);
    setDrawerWidthState(clamped);
    try { localStorage.setItem(DRAWER_WIDTH_KEY, String(clamped)); } catch {}
  };

  const resetDrawerWidth = () => {
    setDrawerWidthState(DEFAULT_DRAWER_WIDTH);
    // Remove rather than write 480, so a new default reaches users who reset.
    try { localStorage.removeItem(DRAWER_WIDTH_KEY); } catch {}
  };

  // Games-pane width: same clamp, separate value.
  const [gamePaneWidth, setGamePaneWidthState] = useState(() =>
    clampDrawerWidth(parseInt(getStored(GAME_WIDTH_KEY, String(DEFAULT_GAME_WIDTH)), 10), window.innerWidth));

  const setGamePaneWidth = (px: number) => {
    const clamped = clampDrawerWidth(px, window.innerWidth);
    setGamePaneWidthState(clamped);
    // The key's presence also records "user has resized": per-game defaults stop applying.
    try { localStorage.setItem(GAME_WIDTH_KEY, String(clamped)); } catch {}
  };

  const resetGamePaneWidth = () => {
    setGamePaneWidthState(DEFAULT_GAME_WIDTH);
    // Removing the key restores per-game defaults.
    try { localStorage.removeItem(GAME_WIDTH_KEY); } catch {}
  };

  // Per-game default on open (gameWidthForOpen), never persisted.
  // The empty dep list is load-bearing: the arcade shell's effect depends on this identity,
  // and a new one after a drag tore down the running game.
  const applyGameDefaultWidth = useCallback((px: number) => {
    setGamePaneWidthState((current) =>
      clampDrawerWidth(gameWidthForOpen(px, current), window.innerWidth));
  }, []);

  useEffect(() => { applyDrawerWidthVar(drawerWidth); }, [drawerWidth]);
  useEffect(() => { applyGameWidthVar(gamePaneWidth); }, [gamePaneWidth]);

  // Re-clamp when the window shrinks.
  useEffect(() => {
    let raf = 0;
    const onResize = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        setDrawerWidthState((w) => clampDrawerWidth(w, window.innerWidth));
        setGamePaneWidthState((w) => clampDrawerWidth(w, window.innerWidth));
      });
    };
    window.addEventListener('resize', onResize);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', onResize); };
  }, []);

  const [userThemes, setUserThemes] = useState<LoadedTheme[]>([]);
  const [userThemesLoaded, setUserThemesLoaded] = useState(false);
  // Seeded from the localStorage mirror so first paint already wears them.
  const [lookOverrides, setLookOverridesState] = useState<LookOverrides>(
    () => parseLookOverrides(getStoredJSON(LOOK_OVERRIDES_KEY, {})),
  );

  // Includes _preview, for engine lookup.
  const allThemesInternal = useMemo(() => [...BUILTIN_THEMES, ...userThemes], [userThemes]);
  // _preview is hidden from pickers.
  const allThemes = useMemo(() => allThemesInternal.filter(t => t.slug !== PREVIEW_SLUG), [allThemesInternal]);
  const activeThemeRaw = useMemo(() => allThemesInternal.find(t => t.slug === activeSlug) ?? BUILTIN_THEMES[0], [allThemesInternal, activeSlug]);

  const selectionGeneration = useRef(0);
  const themesRef = useRef(allThemesInternal);
  themesRef.current = allThemesInternal;

  // A peer window's sync can beat the install notification: load an unknown theme before
  // selecting it, or the uninstall fallback would overwrite the global choice.
  const applyIncomingTheme = useCallback(async (slug: string) => {
    const generation = ++selectionGeneration.current;
    try {
      let loaded: LoadedTheme | undefined;
      if (!themesRef.current.some(t => t.slug === slug)) {
        const raw = await (window as any).claude?.theme?.readFile(slug);
        const theme = validateTheme(JSON.parse(raw));
        if (theme.slug !== slug) return;
        const source = (theme as any).source === 'community' ? 'community' as const : 'user' as const;
        loaded = resolveAllAssetPaths({ ...theme, source });
      }
      if (generation !== selectionGeneration.current) return;
      if (loaded) {
        const incoming = loaded;
        setUserThemes(prev => [...prev.filter(t => t.slug !== slug), incoming]);
      }
      setActiveSlug(slug);
      try { localStorage.setItem(STORAGE_KEY, slug); } catch {}
    } catch {
      // Keep the current theme on unavailable/invalid peer data; never persist a fallback.
    }
  }, []);
  useEffect(() => () => { selectionGeneration.current++; }, []);
  // Installed themes whose file could not be read or checked: still installed, so not a reason to change the choice.
  const unreadable = useRef(new Set<string>());
  const [unreadableThemes, setUnreadableThemes] = useState<UnreadableTheme[]>([]);
  // While a reconnect refresh runs, nothing it does is saved as the user's choice.
  const reconnectRefreshing = useRef(false);

  // The theme with global overrides on top. Anything that WRITES a theme file must use the raw
  // one from allThemes, or it bakes the override in.
  const activeTheme = useMemo(
    () => applyLookOverrides(activeThemeRaw, lookOverrides),
    [activeThemeRaw, lookOverrides],
  );

  // Fall back if the active theme was uninstalled, only after user themes have loaded.
  useEffect(() => {
    if (!userThemesLoaded) return;
    // allThemesInternal, or a _preview activation would count as uninstalled.
    // A broken file draws the built-in look (activeThemeRaw) without overwriting the choice.
    if (!allThemesInternal.find(t => t.slug === activeSlug) && !unreadable.current.has(activeSlug)) {
      // An existing install falls back to Midnight.
      setActiveSlug(installDefault);
      try { localStorage.setItem(STORAGE_KEY, installDefault); } catch {}
      if (!reconnectRefreshing.current) persistAppearance({ theme: installDefault });
    }
  }, [allThemesInternal, activeSlug, userThemesLoaded, installDefault]);

  // The provider can be gone before the async theme read finishes.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reloadUserThemes = useCallback(async (opts?: { keepOnFailure?: boolean }) => {
    try {
      const claude = (window as any).claude;
      if (!claude?.theme?.list) { if (alive.current) setUserThemesLoaded(true); return; }
      const slugs: string[] = await claude.theme.list();
      const loaded: LoadedTheme[] = [];
      const failed: string[] = [];
      const problems: UnreadableTheme[] = [];
      for (const slug of slugs) {
        let raw: string | undefined;
        try {
          raw = await claude.theme.readFile(slug);
          const theme = validateTheme(JSON.parse(raw!));
          const source = (theme as any).source === 'community' ? 'community' as const : 'user' as const;
          loaded.push(resolveAllAssetPaths({ ...theme, source }));
        } catch (e) {
          console.warn(`[ThemeProvider] Failed to load user theme "${slug}":`, e);
          failed.push(slug);
          // A builder preview is half-written for moments at a time; it is not one of the user's themes.
          if (slug !== '_preview') problems.push({ slug, name: manifestName(raw) ?? slug, reason: plainMessage(e) });
        }
      }
      if (!alive.current) return;
      unreadable.current = new Set(failed);
      setUnreadableThemes(problems);
      // On a reconnect refresh, a theme whose read failed keeps its old definition (and a builder
      // preview stays), or the uninstall fallback would fire.
      if (opts?.keepOnFailure) {
        setUserThemes((prev) => [...loaded, ...prev.filter((t) => failed.includes(t.slug) || t.slug === '_preview')]);
      } else setUserThemes(loaded);
      setUserThemesLoaded(true);
    } catch {
      if (alive.current) setUserThemesLoaded(true); // so the fallback can run
    }
  }, []);

  useEffect(() => { reloadUserThemes(); }, [reloadUserThemes]);

  // Disk is the source of truth; read on mount and after a remote reconnect. The generation is
  // checked when it runs, so a choice made while reading wins.
  const loadAppearance = useCallback(async (startedAt?: number) => {
    const generation = startedAt ?? selectionGeneration.current;
    {
      try {
        const claude = (window as any).claude;
        if (!claude?.appearance?.get) return;
        const prefs = await claude.appearance.get();
        meetSharedSettings(prefs);
        if (!prefs) return; // first launch: keep localStorage/defaults

        // With no theme ever chosen, show the install's default without saving it as a choice.
        const kind = parseThemeDefault(prefs.defaultTheme);
        if (kind) {
          setDefaultKind(kind);
          try { localStorage.setItem(THEME_DEFAULT_MIRROR_KEY, kind); } catch {}
          const chosenHere = (() => { try { return !!localStorage.getItem(STORAGE_KEY); } catch { return false; } })();
          if (!(prefs.theme && typeof prefs.theme === 'string') && !chosenHere && generation === selectionGeneration.current) {
            setActiveSlug(defaultThemeFor(kind, prefersDark()));
          }
          const cycleHere = (() => { try { return !!localStorage.getItem(CYCLE_KEY); } catch { return false; } })();
          if (!(Array.isArray(prefs.themeCycle) && prefs.themeCycle.length > 0) && !cycleHere) {
            setCycleListState(defaultCycleFor(kind));
          }
        }
        if (prefs.theme && typeof prefs.theme === 'string' && generation === selectionGeneration.current) {
          void applyIncomingTheme(prefs.theme);
        }
        if (Array.isArray(prefs.themeCycle) && prefs.themeCycle.length > 0) {
          setCycleListState(prefs.themeCycle);
          try { localStorage.setItem(CYCLE_KEY, JSON.stringify(prefs.themeCycle)); } catch {}
        }
        if (typeof prefs.reducedEffects === 'boolean') {
          setReducedEffectsState(prefs.reducedEffects);
          try { localStorage.setItem(REDUCED_EFFECTS_KEY, prefs.reducedEffects ? '1' : ''); } catch {}
        }
        if (typeof prefs.pagesSeeThrough === 'boolean') {
          setPagesSeeThroughState(prefs.pagesSeeThrough);
          try { localStorage.setItem(PAGES_SEE_THROUGH_KEY, prefs.pagesSeeThrough ? '1' : '0'); } catch {}
        }
        if (typeof prefs.showTimestamps === 'boolean') {
          setShowTimestampsState(prefs.showTimestamps);
          try { localStorage.setItem(SHOW_TIMESTAMPS_KEY, prefs.showTimestamps ? '1' : '0'); } catch {}
        }
        if (typeof prefs.showTurnMetadata === 'boolean') {
          setShowTurnMetadataState(prefs.showTurnMetadata);
          try { localStorage.setItem(SHOW_TURN_METADATA_KEY, prefs.showTurnMetadata ? '1' : '0'); } catch {}
        }
        if (typeof prefs.showDeletedArtifacts === 'boolean') {
          setShowDeletedArtifactsState(prefs.showDeletedArtifacts);
          try { localStorage.setItem(SHOW_DELETED_ARTIFACTS_KEY, prefs.showDeletedArtifacts ? '1' : '0'); } catch {}
        }
        if (typeof prefs.contextDisplay === 'string') {
          const mode = parseContextDisplay(prefs.contextDisplay);
          setContextDisplayState(mode);
          try { localStorage.setItem(CONTEXT_DISPLAY_KEY, mode); } catch {}
        }
        // `in`, not truthiness: an empty object means "all back to Theme's choice".
        if ('lookOverrides' in prefs) {
          const look = parseLookOverrides(prefs.lookOverrides);
          setLookOverridesState(look);
          try { localStorage.setItem(LOOK_OVERRIDES_KEY, JSON.stringify(look)); } catch {}
        }
      } catch {}
    }
  }, [applyIncomingTheme]);
  useEffect(() => { void loadAppearance(); }, [loadAppearance]);

  // theme:reload and appearance:sync are one-shot pushes a sleeping phone misses. Themes are
  // re-read first so a newly installed one exists before the saved slug is looked up.
  useOnRemoteReconnect(() => {
    // Taken before the reload, so a theme picked meanwhile wins.
    const startedAt = selectionGeneration.current;
    reconnectRefreshing.current = true;
    void reloadUserThemes({ keepOnFailure: true }).then(() => loadAppearance(startedAt)).finally(() => { setTimeout(() => { reconnectRefreshing.current = false; }, 100); });
  });

  // Peer windows already persisted: update memory and localStorage only, never re-broadcast.
  useEffect(() => {
    const onSync = (window as any).claude?.appearance?.onSync;
    if (typeof onSync !== 'function') return;
    const take = (prefs: any) => {
      if (!prefs || typeof prefs !== 'object') return;
      takeSharedSettings(prefs);
      if (typeof prefs.theme === 'string' && prefs.theme) {
        void applyIncomingTheme(prefs.theme);
      }
      if (Array.isArray(prefs.themeCycle) && prefs.themeCycle.length > 0) {
        setCycleListState(prefs.themeCycle);
        try { localStorage.setItem(CYCLE_KEY, JSON.stringify(prefs.themeCycle)); } catch {}
      }
      if (typeof prefs.reducedEffects === 'boolean') {
        setReducedEffectsState(prefs.reducedEffects);
        try { localStorage.setItem(REDUCED_EFFECTS_KEY, prefs.reducedEffects ? '1' : ''); } catch {}
      }
      if (typeof prefs.pagesSeeThrough === 'boolean') {
        setPagesSeeThroughState(prefs.pagesSeeThrough);
        try { localStorage.setItem(PAGES_SEE_THROUGH_KEY, prefs.pagesSeeThrough ? '1' : '0'); } catch {}
      }
      if (typeof prefs.showTimestamps === 'boolean') {
        setShowTimestampsState(prefs.showTimestamps);
        try { localStorage.setItem(SHOW_TIMESTAMPS_KEY, prefs.showTimestamps ? '1' : '0'); } catch {}
      }
      if (typeof prefs.showTurnMetadata === 'boolean') {
        setShowTurnMetadataState(prefs.showTurnMetadata);
        try { localStorage.setItem(SHOW_TURN_METADATA_KEY, prefs.showTurnMetadata ? '1' : '0'); } catch {}
      }
      if (typeof prefs.showDeletedArtifacts === 'boolean') {
        setShowDeletedArtifactsState(prefs.showDeletedArtifacts);
        try { localStorage.setItem(SHOW_DELETED_ARTIFACTS_KEY, prefs.showDeletedArtifacts ? '1' : '0'); } catch {}
      }
      if (typeof prefs.contextDisplay === 'string') {
        const mode = parseContextDisplay(prefs.contextDisplay);
        setContextDisplayState(mode);
        try { localStorage.setItem(CONTEXT_DISPLAY_KEY, mode); } catch {}
      }
      if ('lookOverrides' in prefs) {
        // The peer's edit is newer and already persisted; drop our pending write.
        pendingLookWrite.current = null;
        const look = parseLookOverrides(prefs.lookOverrides);
        setLookOverridesState(look);
        try { localStorage.setItem(LOOK_OVERRIDES_KEY, JSON.stringify(look)); } catch {}
      }
    };
    const unsub = onSync(take);
    // What another device sent: only the rows that arrived, so nothing else the person is changing is re-read over.
    const offArrived = onSettingsArrived(APPEARANCE_ROWS, (rows) => {
      void (window as any).claude?.appearance?.get?.()?.then((saved: any) => {
        if (!saved) return;
        // WHY: a look being dragged right now is newer than what arrived, and is sent over it
        take(Object.fromEntries([...rows].filter((r) => saved[r] !== undefined && !(r === 'lookOverrides' && pendingLookWrite.current)).map((r) => [r, saved[r]])));
      }).catch(() => undefined /* benign: read at the next start */);
    });
    return () => { offArrived(); try { unsub?.(); } catch {} };
  }, [applyIncomingTheme]);

  const [prePreviewSlug, setPrePreviewSlug] = useState<string | null>(null);

  // Keep lasts until the preview changes again.
  const [previewKept, setPreviewKept] = useState(false);

  // A _preview folder that existed before launch gets no add event, so switch to it once.
  // Never persisted.
  useEffect(() => {
    if (!userThemesLoaded) return;
    if (activeSlug === PREVIEW_SLUG) return; // shouldn't be stored, but guard
    if (!userThemes.some(t => t.slug === PREVIEW_SLUG) || getStored(PREVIEW_DISMISSED_KEY, '') === '1' || !previewShowsHere()) return;
    setPrePreviewSlug(p => p ?? activeSlug);
    setActiveSlug(PREVIEW_SLUG);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userThemesLoaded]);

  // Hot reload from the main process.
  useEffect(() => {
    const claude = (window as any).claude;
    if (!claude?.theme?.onReload) return;
    const cleanup = claude.theme.onReload((slug: string) => {
      claude.theme.readFile(slug).then((raw: string | null) => {
        // A phone gets null when the computer never answered (nothing learned, keep everything) and an
        // { ok: false } object when the computer says it cannot read the theme.
        if (raw === null) return;
        if (typeof raw !== 'string') throw new Error('theme file could not be read');
        try {
          const theme = validateTheme(JSON.parse(raw));
          const source = (theme as any).source === 'community' ? 'community' as const : 'user' as const;
          bumpAssetVersion(slug);
          const loaded: LoadedTheme = resolveAllAssetPaths({ ...theme, source });
          // Dir name and manifest slug must match, or the default theme shows silently.
          if (theme.slug !== slug) {
            console.warn(
              `[ThemeProvider] Slug mismatch for theme dir "${slug}": manifest.slug is "${theme.slug}". ` +
              `The app keys activeSlug on the directory name — this theme will silently fall back to the default.`
            );
          }
          setUnreadableThemes(prev => prev.filter(t => t.slug !== slug));
          setUserThemes(prev => {
            const idx = prev.findIndex(t => t.slug === slug);
            if (idx >= 0) { const next = [...prev]; next[idx] = loaded; return next; }
            return [...prev, loaded];
          });

          if (slug === PREVIEW_SLUG) {
            try { localStorage.removeItem(PREVIEW_DISMISSED_KEY); } catch {}
            setPreviewKept(false);
            if (!previewShowsHere()) return;
            // Auto-switch to preview theme, remembering previous
            setActiveSlug(prev => {
              // Each takeover: a theme picked since the last preview is the one to return to.
              if (prev !== PREVIEW_SLUG) setPrePreviewSlug(prev);
              return slug;
            });
          } else {
            // Only if the user is viewing it.
            setActiveSlug(prev => {
              if (prev !== slug) return prev;
              try { localStorage.setItem(STORAGE_KEY, slug); } catch {}
              return slug;
            });
          }
        } catch (e) {
          console.warn(`[ThemeProvider] Hot-reload failed for "${slug}":`, e);
        }
      }).catch(async () => {
        // Read failed: the theme was likely deleted.
        if (slug === PREVIEW_SLUG) {
          // Preview removed: revert.
          setUserThemes(prev => prev.filter(t => t.slug !== PREVIEW_SLUG));
          setActiveSlug(prev => {
            if (prev !== PREVIEW_SLUG) return prev;
            const revert = prePreviewSlug ?? installDefaultRef.current;
            setPrePreviewSlug(null);
            try { localStorage.setItem(STORAGE_KEY, revert); } catch {}
            persistAppearance({ theme: revert });
            return revert;
          });
          return;
        }
        // Only when the folder is really gone: a half-written file stays listed and is kept. The fallback
        // above then runs if it was the active theme. Every window hears this, not just the one that removed it.
        const slugs: string[] | null = await Promise.resolve(claude.theme.list?.()).catch((e: unknown) => {
          console.warn(`[ThemeProvider] Could not check whether "${slug}" was removed:`, e);
          return null;
        });
        if (!slugs || slugs.includes(slug)) return;
        unreadable.current.delete(slug);
        setUserThemes(prev => prev.filter(t => t.slug !== slug));
      });
    });
    return cleanup;
  }, [prePreviewSlug]);

  // A downloaded theme is not read yet at mount, so activeTheme is the built-in Light standing in. Applying it flashed a
  // dark theme light, over the colours index.html had painted, and saved Light's for the next launch.
  const standingIn = !userThemesLoaded && !allThemesInternal.some(t => t.slug === activeSlug);

  // Apply the theme to the DOM.
  useEffect(() => {
    // A screen that cannot load the theme's pictures (an older computer) gets colours and
    // shape but no background. Dropping `background` also turns glass off.
    if (!standingIn) applyThemeToDom(
      !getCapabilities().themePictures ? { ...activeTheme, background: undefined } : activeTheme,
      reducedEffects,
    );
    applyHighlightTheme(activeTheme.dark);

    // Window and dock icon (no-op on Android, which omits window.*). Only a theme's declared
    // appIcon; others send null to restore the app's own. No tinting.
    const anyWin = window as unknown as { claude?: { window?: { setIcon?: (set: ThemeIconSet | null) => Promise<void> } } };
    const setIconFn = anyWin.claude?.window?.setIcon;
    if (setIconFn) {
      setIconFn(themeIconSet(activeTheme)).catch(() => {});
    }

    // applyThemeFont injects the Google Fonts link and sets --font-sans/--font-mono.
    if (activeTheme.font?.family) {
      setFontState(activeTheme.font.family);
      applyThemeFont(activeTheme.font);
    } else {
      setFontState(DEFAULT_FONT_FAMILY);
      applyThemeFont(undefined); // clears an injected font link
      applyFont(DEFAULT_FONT_FAMILY);
    }
    // Layout effects in this commit run before this passive effect, so DOM readers key on
    // this counter, not on `theme`.
    setThemeApplied((n) => n + 1);
  }, [activeTheme, reducedEffects, standingIn]);

  const setTheme = useCallback((slug: string) => {
    selectionGeneration.current++;
    setActiveSlug(slug);
    try { localStorage.setItem(STORAGE_KEY, slug); } catch {}
    if (slug !== PREVIEW_SLUG) {
      if (themesRef.current.some(t => t.slug === PREVIEW_SLUG)) {
        try { localStorage.setItem(PREVIEW_DISMISSED_KEY, '1'); } catch {}
      }
      persistAppearance({ theme: slug });
    }
  }, []);

  const setCycleList = useCallback((list: string[]) => {
    // An emptied list falls back to the install's default cycle.
    const safe = list.length > 0 ? list : defaultCycleFor(defaultKind);
    setCycleListState(safe);
    try { localStorage.setItem(CYCLE_KEY, JSON.stringify(safe)); } catch {}
    persistAppearance({ themeCycle: safe });
  }, [defaultKind]);

  const setReducedEffects = useCallback((v: boolean) => {
    setReducedEffectsState(v);
    try { localStorage.setItem(REDUCED_EFFECTS_KEY, v ? '1' : ''); } catch {}
    persistAppearance({ reducedEffects: v });
  }, []);

  // An <html> attribute (present = off): pages and Office already watch those attributes.
  useEffect(() => {
    document.documentElement.toggleAttribute(PAGES_SOLID_ATTR, !pagesSeeThrough);
  }, [pagesSeeThrough]);

  const setPagesSeeThrough = useCallback((v: boolean) => {
    setPagesSeeThroughState(v);
    try { localStorage.setItem(PAGES_SEE_THROUGH_KEY, v ? '1' : '0'); } catch {}
    persistAppearance({ pagesSeeThrough: v });
  }, []);

  const setShowTimestamps = useCallback((v: boolean) => {
    setShowTimestampsState(v);
    try { localStorage.setItem(SHOW_TIMESTAMPS_KEY, v ? '1' : '0'); } catch {}
    persistAppearance({ showTimestamps: v });
  }, []);

  const setShowTurnMetadata = useCallback((v: boolean) => {
    setShowTurnMetadataState(v);
    try { localStorage.setItem(SHOW_TURN_METADATA_KEY, v ? '1' : '0'); } catch {}
    persistAppearance({ showTurnMetadata: v });
  }, []);

  const setShowDeletedArtifacts = useCallback((v: boolean) => {
    setShowDeletedArtifactsState(v);
    try { localStorage.setItem(SHOW_DELETED_ARTIFACTS_KEY, v ? '1' : '0'); } catch {}
    persistAppearance({ showDeletedArtifacts: v });
  }, []);

  const setContextDisplay = useCallback((v: ContextDisplay) => {
    setContextDisplayState(v);
    try { localStorage.setItem(CONTEXT_DISPLAY_KEY, v); } catch {}
    persistAppearance({ contextDisplay: v });
  }, []);

  // Persisted whole: disk merges top-level keys, so a partial object would keep cleared
  // fields. Sliders call this every tick and `appearance:set` blocks the main process, so only
  // the disk write is throttled, and flushed on unmount/close.
  const pendingLookWrite = useRef<LookOverrides | null>(null);
  const lookWriteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushLookWrite = useCallback(() => {
    if (lookWriteTimer.current !== null) { clearTimeout(lookWriteTimer.current); lookWriteTimer.current = null; }
    const pending = pendingLookWrite.current;
    pendingLookWrite.current = null;
    if (pending) writeAppearance({ lookOverrides: pending });
  }, []);
  const setLookOverrides = useCallback((next: LookOverrides) => {
    const clean = parseLookOverrides(next);
    setLookOverridesState(clean);
    try { localStorage.setItem(LOOK_OVERRIDES_KEY, JSON.stringify(clean)); } catch {}
    broadcastAppearance({ lookOverrides: clean });
    pendingLookWrite.current = clean;
    // Trailing throttle.
    if (lookWriteTimer.current === null) {
      lookWriteTimer.current = setTimeout(flushLookWrite, LOOK_PERSIST_MS);
    }
  }, [flushLookWrite]);
  // pagehide covers closes where beforeunload is skipped.
  useEffect(() => {
    window.addEventListener('beforeunload', flushLookWrite);
    window.addEventListener('pagehide', flushLookWrite);
    return () => {
      window.removeEventListener('beforeunload', flushLookWrite);
      window.removeEventListener('pagehide', flushLookWrite);
      flushLookWrite();
    };
  }, [flushLookWrite]);

  const keepPreview = useCallback(() => setPreviewKept(true), []);
  const undoPreview = useCallback(() => {
    const back = prePreviewSlug ?? installDefaultRef.current;
    setPrePreviewSlug(null);
    if (!isRemoteMode()) { setTheme(back); return; }
    // A preview is never saved, so leaving it on a phone must not rewrite the computer's choice.
    selectionGeneration.current++;
    setActiveSlug(back);
    try { localStorage.setItem(PREVIEW_DISMISSED_KEY, '1'); } catch {}
  }, [prePreviewSlug, setTheme]);
  const previewing = activeSlug === PREVIEW_SLUG && !previewKept;

  const cycleTheme = useCallback(() => {
    // Cycling is a newer choice than an in-flight peer read.
    selectionGeneration.current++;
    setActiveSlug(prev => {
      // From preview, cycle from the pre-preview theme.
      if (prev === PREVIEW_SLUG && prePreviewSlug) {
        setPrePreviewSlug(null);
        try { localStorage.setItem(STORAGE_KEY, prePreviewSlug); } catch {}
        persistAppearance({ theme: prePreviewSlug });
        return prePreviewSlug;
      }
      const pool = allThemes.filter(t => cycleList.includes(t.slug));
      if (pool.length === 0) return prev;
      const idx = pool.findIndex(t => t.slug === prev);
      const next = idx === -1 ? pool[0].slug : pool[(idx + 1) % pool.length].slug;
      try { localStorage.setItem(STORAGE_KEY, next); } catch {}
      persistAppearance({ theme: next });
      return next;
    });
  }, [allThemes, cycleList, prePreviewSlug]);

  const bgStyle = useMemo(
    () => buildBackgroundStyle(activeTheme.background) as Record<string, string> | null,
    [activeTheme.background],
  );
  const patternStyle = useMemo(
    () => buildPatternStyle(activeTheme.background?.pattern, activeTheme.background?.['pattern-opacity']) as Record<string, string> | null,
    [activeTheme.background?.pattern, activeTheme.background?.['pattern-opacity']],
  );

  const value = useMemo(() => ({
    theme: activeSlug, setTheme, cycleTheme,
    previewing, keepPreview, undoPreview,
    cycleList, setCycleList, font,
    reducedEffects, setReducedEffects, pagesSeeThrough, setPagesSeeThrough, themeApplied,
    showTimestamps, setShowTimestamps,
    showTurnMetadata, setShowTurnMetadata,
    showDeletedArtifacts, setShowDeletedArtifacts,
    contextDisplay, setContextDisplay,
    drawerWidth, setDrawerWidth, resetDrawerWidth,
    gamePaneWidth, setGamePaneWidth, resetGamePaneWidth, applyGameDefaultWidth,
    allThemes, activeTheme, bgStyle, patternStyle,
    lookOverrides, setLookOverrides, reloadUserThemes, unreadableThemes,
  }), [activeSlug, setTheme, cycleTheme, previewing, keepPreview, undoPreview, cycleList, setCycleList, font,
       reducedEffects, setReducedEffects, pagesSeeThrough, setPagesSeeThrough, themeApplied, showTimestamps, setShowTimestamps,
       showTurnMetadata, setShowTurnMetadata,
       showDeletedArtifacts, setShowDeletedArtifacts,
       contextDisplay, setContextDisplay,
       // Width setters are left out on purpose: nothing stale in them.
       drawerWidth, gamePaneWidth,
       allThemes, activeTheme, bgStyle, patternStyle, lookOverrides, setLookOverrides, reloadUserThemes, unreadableThemes]);

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() { return useContext(ThemeContext); }
