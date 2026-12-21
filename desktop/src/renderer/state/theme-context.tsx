import { workbenchReducedEffects } from '../workbench-mode';
import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';

import { validateTheme } from '../themes/theme-validator';
import { applyThemeToDom, applyThemeFont, buildBackgroundStyle, buildPatternStyle } from '../themes/theme-engine';
import { getCapabilities } from '../platform';
import type { ThemeDefinition, LoadedTheme } from '../themes/theme-types';
import { resolveAllAssetPaths } from '../themes/theme-asset-resolver';
import { defaultCycleFor, defaultThemeFor, guessThemeDefault, parseThemeDefault, THEME_DEFAULT_MIRROR_KEY, type ThemeDefaultKind } from '../../shared/theme-default';
import { applyLookOverrides, parseLookOverrides, PAGES_SOLID_ATTR, type LookOverrides } from '../themes/look-overrides';
import { clampDrawerWidth, applyDrawerWidthVar, DRAWER_WIDTH_KEY, DEFAULT_DRAWER_WIDTH,
         applyGameWidthVar, GAME_WIDTH_KEY, DEFAULT_GAME_WIDTH, gameWidthForOpen } from './drawer-width';

// Built-in themes imported as JSON (Vite handles JSON imports natively)
import lightJson from '../themes/builtin/light.json';
import darkJson from '../themes/builtin/dark.json';
import midnightJson from '../themes/builtin/midnight.json';
import cremeJson from '../themes/builtin/creme.json';
import youcodedJson from '../themes/builtin/youcoded.json';
import youcodedNightJson from '../themes/builtin/youcoded-night.json';
import youcodedWall from '../themes/builtin/assets/youcoded-wallpaper.jpg';
import youcodedWallTerminal from '../themes/builtin/assets/youcoded-wallpaper-terminal.webp';
import youcodedNightWall from '../themes/builtin/assets/youcoded-night-wallpaper.jpg';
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

// WHY data: URLs for the buddy, not file URLs: MascotRig fetch()es the rig, and a bundled
// file:// URL is not fetchable in every build (the packaged app, Android); a data: URL is,
// everywhere. Each drawing is ~20-27KB (its blurred glass is an embedded PNG).
const svgData = (raw: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(raw)}`;

/** A built-in theme with a picture and the glass buddy: the asset resolver leaves
 *  built-ins alone (it only rewrites community `assets/...` paths), so the bundled files'
 *  URLs go in here. */
function withWallpaper(json: unknown, value: string, terminal: string, buddy: [string, string, string, string, string]): LoadedTheme {
  const t = json as ThemeDefinition;
  return {
    ...t,
    background: { ...t.background!, value, 'terminal-value': terminal },
    // The glass buddy (theme questions deck T-4): drawn by scripts/brand/glass-buddy.py in
    // the workspace from the default rig's skeleton, so every pose still works.
    mascot: lazyMascot(buddy),
    source: 'youcoded-core',
  };
}

/** The five poses as data: URLs, each built the first time something reads it.
 *  WHY lazy (final review F47, Destin picked it on final-review#Q-6): encoding all ten
 *  drawings (~250KB) ran at import in every window — the buddy window too — whether or not
 *  a YouCoded theme was ever shown. A getter encodes a pose only when the active theme (or a
 *  preview of it) reads it, then keeps the result, so each read after that is the same
 *  string (no re-render churn) and every reader (`theme.mascot.rig`, a spread, JSON) still
 *  sees a plain string property. */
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

const BUILTIN_THEMES: LoadedTheme[] = [
  { ...(lightJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  { ...(darkJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  { ...(midnightJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  { ...(cremeJson as unknown as ThemeDefinition), source: 'youcoded-core' },
  // The YouCoded pair (theme questions deck, Destin 2026-10-04): brand purple, the
  // glow-and-silk picture (deck yc-walls-2, "Richer"), Outfit for text. Drawn by
  // the workspace's scripts/brand/theme-walls.html (?w=gs2), so the app owns them.
  withWallpaper(youcodedJson, youcodedWall, youcodedWallTerminal, [ycRig, ycIdle, ycWelcome, ycCurious, ycShocked]),
  withWallpaper(youcodedNightJson, youcodedNightWall, youcodedNightWallTerminal, [ycnRig, ycnIdle, ycnWelcome, ycnCurious, ycnShocked]),
];

const DEFAULT_FONT_FAMILY = "'Cascadia Mono', 'Cascadia Code', 'Fira Code', monospace";

const STORAGE_KEY = 'youcoded-theme';
const CYCLE_KEY = 'youcoded-theme-cycle';
const REDUCED_EFFECTS_KEY = 'youcoded-reduced-effects';
// "Show theme background behind pages" — stored as '0' only when OFF; absent = ON (the default).
const PAGES_SEE_THROUGH_KEY = 'youcoded-pages-see-through';
const SHOW_TIMESTAMPS_KEY = 'youcoded-show-timestamps';
const SHOW_TURN_METADATA_KEY = 'youcoded-show-turn-metadata';
// Artifact viewer: filter Session Drawer / Project View to "Documents and
// Mockups" by default. Stored as '0' / '1' (default '1' — code & configs
// hidden) so non-technical users see only the readable outputs first.
// Artifact viewer: include "deleted" artifacts in the list. Default OFF —
// deleted artifacts (explicit deletes + files missing from disk) are hidden.
const SHOW_DELETED_ARTIFACTS_KEY = 'youcoded-show-deleted-artifacts';
// StatusBar context pill: render the remaining window as a PERCENTAGE ('percent',
// the long-standing default) or as an absolute "used / window" token count
// ('tokens'). Purely presentational — the color band is driven by the same
// percentage in BOTH modes, so green/amber/red never changes meaning.
const CONTEXT_DISPLAY_KEY = 'youcoded-context-display';
// WHY a new key and not the old 'youcoded-glass-overrides': per-theme glass tweaks were
// retired (Destin, 2026-09-24 — one global override instead), and dropped rather than
// migrated. The old key and the old `glassOverrides` field in youcoded-appearance.json are
// simply never read again.
const LOOK_OVERRIDES_KEY = 'youcoded-look-overrides';
// WHY the YouCoded pair, chosen by the computer's own light/dark setting (theme questions
// deck T-1/T-5, Destin 2026-10-04): setup is brand lavender, and opening a new install in
// near-black Midnight was the sharpest jump of the first run. NEW installs only (final review
// F1): an install already in use before this release stays on Midnight and the old cycle —
// see shared/theme-default.ts for how the host tells the two apart.
function prefersDark(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}
function safeStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
/** Only the no-provider context default; the provider works out the install's own default. */
const DEFAULT_THEME = defaultThemeFor('youcoded', prefersDark());
const DEFAULT_CYCLE = defaultCycleFor('youcoded');

/** How the StatusBar context pill renders the window: '45% Remaining' vs
 *  '35.2k / 64k'. Both are colored by the same percentage. */
export type ContextDisplay = 'percent' | 'tokens';
/** Anything not exactly 'tokens' reads back as 'percent' — a corrupt or
 *  hand-edited localStorage value must not produce a third, undefined mode. */
export function parseContextDisplay(raw: string | null | undefined): ContextDisplay {
  return raw === 'tokens' ? 'tokens' : 'percent';
}

/** Reserved slug for live-preview during /theme-builder — auto-switches on write, reverts on delete. */
const PREVIEW_SLUG = '_preview';

interface ThemeContextValue {
  theme: string;
  setTheme: (slug: string) => void;
  cycleTheme: () => void;
  cycleList: string[];
  setCycleList: (list: string[]) => void;
  font: string;
  reducedEffects: boolean;
  setReducedEffects: (v: boolean) => void;
  /** Settings → Appearance → "Show theme background behind pages". One global switch (default ON): pages and Office let the
   *  theme's wallpaper show through their frosted pane. Only has a visible effect on wallpaper themes in a floating style. */
  pagesSeeThrough: boolean;
  setPagesSeeThrough: (v: boolean) => void;
  /** Bumped one render after the theme (or Reduced Effects) has been written
   *  to the DOM. Key on THIS to read the theme back out of the DOM. */
  themeApplied: number;
  showTimestamps: boolean;
  setShowTimestamps: (v: boolean) => void;
  showTurnMetadata: boolean;
  setShowTurnMetadata: (v: boolean) => void;
  showDeletedArtifacts: boolean;
  setShowDeletedArtifacts: (v: boolean) => void;
  /** StatusBar context pill: '%' remaining vs an absolute "used / window" count.
   *  Presentation only — the color band uses the percentage in both modes. */
  contextDisplay: ContextDisplay;
  setContextDisplay: (v: ContextDisplay) => void;
  /** Artifact drawer width in px (youcoded#105). Committed value — the live
   *  drag previews via the <html> CSS var and commits here on pointer-up. */
  drawerWidth: number;
  setDrawerWidth: (px: number) => void;
  /** Double-click-the-handle reset: back to 480 and forget the stored pref. */
  resetDrawerWidth: () => void;
  /** Games-pane width in px (spec §4.3). SEPARATE from drawerWidth on purpose —
   *  resizing the chess board must not move the user's document drawer. */
  gamePaneWidth: number;
  setGamePaneWidth: (px: number) => void;
  /** Double-click-the-handle reset: forget the stored pref, which also hands
   *  control back to the per-game defaults. */
  resetGamePaneWidth: () => void;
  /** Open a game at ITS default width — but only while the user has never
   *  resized the pane. Once they have, their width wins forever. Does not
   *  persist: a default the user didn't choose must not masquerade as one.
   *  Call site (arcade shell, when a game opens):
   *    useEffect(() => { if (openGame) applyGameDefaultWidth(openGame.defaultPaneWidth); }, [openGame]); */
  applyGameDefaultWidth: (px: number) => void;
  allThemes: LoadedTheme[];
  activeTheme: LoadedTheme;
  bgStyle: Record<string, string> | null;
  patternStyle: Record<string, string> | null;
  /** The user's global look choices, laid over every theme (look-overrides.ts).
   *  An absent field means "Theme's choice". */
  lookOverrides: LookOverrides;
  /** Replace the whole set — callers spread the current value to change one field,
   *  and delete a field to hand it back to the theme. */
  setLookOverrides: (next: LookOverrides) => void;
  /** Re-read user themes from disk. Call after install/uninstall so the
   *  context's userThemes list stays in sync (the active-theme fallback
   *  effect then auto-resets to the default if the active slug vanished). */
  reloadUserThemes: () => Promise<void>;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: DEFAULT_THEME, setTheme: () => {}, cycleTheme: () => {},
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
});

function getStored(key: string, fallback: string): string {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function getStoredJSON<T>(key: string, fallback: T): T {
  try { const s = localStorage.getItem(key); return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}

/** Fire-and-forget write of appearance prefs to disk via IPC, plus a peer-
 *  window broadcast so ThemeProvider in other windows applies the change
 *  live (no reload). The broadcast is a no-op on single-window hosts. */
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

/** How often, at most, a Look-slider drag is written to disk (trailing). */
export const LOOK_PERSIST_MS = 300;

function applyFont(font: string) {
  document.documentElement.style.setProperty('--font-sans', font);
  document.documentElement.style.setProperty('--font-mono', font);
}

// WHY dynamic imports (2026-09-16 audit W25): both highlight.js stylesheets
// used to be static `?inline` imports, so the entry bundle carried the one the
// active theme never uses. Each is now its own chunk, fetched the first time a
// theme of that polarity is applied and kept for the rest of the run. A theme
// change is a user action; the sheet lands within the same tick on desktop.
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

// Once the active sheet is in, fetch the other polarity when the browser is
// idle (setTimeout where requestIdleCallback is missing — jsdom, old WebViews)
// so the first theme switch — over remote access, where a chunk is a network
// round-trip — does not briefly show the wrong code colours.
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

// The polarity last asked for. A slower load for an earlier request must not
// land over a later one (light → dark → light before the dark sheet arrived).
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

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Which default this install is on (new install → YouCoded pair, existing → Midnight). Starts as the
  // renderer's guess and is replaced by the host's recorded answer in loadAppearance below.
  const [defaultKind, setDefaultKind] = useState<ThemeDefaultKind>(() => guessThemeDefault(safeStorage()));
  const installDefault = defaultThemeFor(defaultKind, prefersDark());
  const installDefaultRef = useRef(installDefault);
  installDefaultRef.current = installDefault;
  const [activeSlug, setActiveSlug] = useState(() => getStored(STORAGE_KEY, installDefault));
  const [cycleList, setCycleListState] = useState<string[]>(() => getStoredJSON(CYCLE_KEY, defaultCycleFor(defaultKind)));
  const [font, setFontState] = useState(DEFAULT_FONT_FAMILY);
  // workbenchReducedEffects: `?reduced=1` in the workbench only, so the solid look can be photographed (always false in the app).
  const [reducedEffects, setReducedEffectsState] = useState(() => getStored(REDUCED_EFFECTS_KEY, '') === '1' || workbenchReducedEffects());
  const [pagesSeeThrough, setPagesSeeThroughState] = useState(() => getStored(PAGES_SEE_THROUGH_KEY, '1') !== '0');
  // See the interface: a counter for consumers that read the theme back out of the DOM.
  const [themeApplied, setThemeApplied] = useState(0);
  const [showTimestamps, setShowTimestampsState] = useState(() => getStored(SHOW_TIMESTAMPS_KEY, '1') !== '0');
  // Task 5.1: opt-in per-turn metadata strip (model, tokens, cache hit %).
  // Defaults to false — advanced diagnostic signal, mirrors the "default hidden"
  // treatment of StatusBar's derived-metric widgets (commit da18ee7).
  const [showTurnMetadata, setShowTurnMetadataState] = useState(() => getStored(SHOW_TURN_METADATA_KEY, '') === '1');
  // Artifact viewer "Hide code & configs" toggle. Default ON for non-technical
  // users — they only see Documents & mockups in the drawer / Project View.
  // Artifact viewer "Show deleted" toggle. Default OFF — hide both explicit
  // delete versions AND artifacts whose underlying file has gone missing.
  const [showDeletedArtifacts, setShowDeletedArtifactsState] = useState(() => getStored(SHOW_DELETED_ARTIFACTS_KEY, '') === '1');
  const [contextDisplay, setContextDisplayState] = useState<ContextDisplay>(() => parseContextDisplay(getStored(CONTEXT_DISPLAY_KEY, 'percent')));
  // Artifact drawer width (youcoded#105). Clamped at load so a pref saved on
  // a big monitor can't overflow a smaller window on next launch.
  const [drawerWidth, setDrawerWidthState] = useState(() =>
    clampDrawerWidth(parseInt(getStored(DRAWER_WIDTH_KEY, String(DEFAULT_DRAWER_WIDTH)), 10), window.innerWidth));

  const setDrawerWidth = (px: number) => {
    const clamped = clampDrawerWidth(px, window.innerWidth);
    setDrawerWidthState(clamped);
    try { localStorage.setItem(DRAWER_WIDTH_KEY, String(clamped)); } catch {}
  };

  const resetDrawerWidth = () => {
    setDrawerWidthState(DEFAULT_DRAWER_WIDTH);
    // Remove (don't write 480) so a future default change reaches users who reset.
    try { localStorage.removeItem(DRAWER_WIDTH_KEY); } catch {}
  };

  // Games-pane width (spec §4.3). Deliberately a SECOND, independent width on
  // the same clamp — sharing the drawer's would make resizing a game board
  // silently resize the artifact drawer too. Same load/clamp/persist shape as
  // above; the ONLY difference is what "no stored value" means (see below).
  const [gamePaneWidth, setGamePaneWidthState] = useState(() =>
    clampDrawerWidth(parseInt(getStored(GAME_WIDTH_KEY, String(DEFAULT_GAME_WIDTH)), 10), window.innerWidth));

  const setGamePaneWidth = (px: number) => {
    const clamped = clampDrawerWidth(px, window.innerWidth);
    setGamePaneWidthState(clamped);
    // Writing the key is ALSO how "the user has resized this pane" is recorded —
    // from here on, per-game defaults stop overriding their choice.
    try { localStorage.setItem(GAME_WIDTH_KEY, String(clamped)); } catch {}
  };

  const resetGamePaneWidth = () => {
    setGamePaneWidthState(DEFAULT_GAME_WIDTH);
    // Removing the key restores per-game defaults, not just the 420 fallback.
    try { localStorage.removeItem(GAME_WIDTH_KEY); } catch {}
  };

  // Per-game default (spec §4.3). Call this when a game opens, with that game's
  // registry `defaultPaneWidth`. gameWidthForOpen is the whole rule: it hands
  // back the user's own width the moment they have resized the pane even once,
  // and the game's default until then. Deliberately does NOT persist and does
  // NOT write the key — a width the user never chose must not start
  // masquerading as one, and the NEXT game's default has to still apply.
  //
  // useCallback WITH AN EMPTY DEP LIST IS LOAD-BEARING, not a micro-optimization.
  // The arcade shell runs this in an effect keyed on the game that is open, so
  // this function's identity is part of that effect's trigger. Recreated per
  // render, it changed every time gamePaneWidth changed — i.e. every time the
  // user finished dragging the pane — which re-fired the effect and tore down
  // the run in progress: drag the pane wider mid-Flappy and the game vanished.
  // It closes over nothing that can go stale (the setter is stable, the width
  // arrives through the functional update, and the clamp reads window at call
  // time), so an empty dep list is also correct on its own terms.
  const applyGameDefaultWidth = useCallback((px: number) => {
    setGamePaneWidthState((current) =>
      clampDrawerWidth(gameWidthForOpen(px, current), window.innerWidth));
  }, []);

  // Keep the <html> var in sync with the committed value…
  useEffect(() => { applyDrawerWidthVar(drawerWidth); }, [drawerWidth]);
  useEffect(() => { applyGameWidthVar(gamePaneWidth); }, [gamePaneWidth]);

  // …and re-clamp when the window shrinks (debounced via rAF; resize storms
  // are cheap no-ops when the clamp doesn't change the value).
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
  // The user's global look overrides. Seeded from the localStorage mirror so the
  // first paint already wears them (the disk copy lands a tick later, below).
  const [lookOverrides, setLookOverridesState] = useState<LookOverrides>(
    () => parseLookOverrides(getStoredJSON(LOOK_OVERRIDES_KEY, {})),
  );

  // All themes including _preview (for engine lookup) — memoized to stabilize references
  const allThemesInternal = useMemo(() => [...BUILTIN_THEMES, ...userThemes], [userThemes]);
  // Public list excludes _preview (UI pickers shouldn't show it)
  const allThemes = useMemo(() => allThemesInternal.filter(t => t.slug !== PREVIEW_SLUG), [allThemesInternal]);
  const activeThemeRaw = useMemo(() => allThemesInternal.find(t => t.slug === activeSlug) ?? BUILTIN_THEMES[0], [allThemesInternal, activeSlug]);

  const selectionGeneration = useRef(0);
  const themesRef = useRef(allThemesInternal);
  themesRef.current = allThemesInternal;

  // WHY: appearance sync can beat the install notification in another window.
  // Never expose an unknown slug to the uninstall fallback: load it first,
  // then publish the definition and selection together. A failed peer read is
  // not authority to overwrite global appearance, nor is a late read a choice.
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
  // True while a reconnect refresh is in flight (and a moment after): nothing it does may be written back as the user's choice.
  const reconnectRefreshing = useRef(false);

  // The theme as the user sees it: its own choices, with any global override on top.
  // WHY every source (user themes too): the override is the user's, not the theme's —
  // a theme they built still follows it. Anything that WRITES a theme file must read the
  // raw theme from allThemes, never this, or it would bake the override into the file.
  const activeTheme = useMemo(
    () => applyLookOverrides(activeThemeRaw, lookOverrides),
    [activeThemeRaw, lookOverrides],
  );

  // Fallback if active theme was uninstalled (slug no longer in allThemes).
  // Guard: skip until user themes have loaded, otherwise a valid community/user
  // theme would be falsely detected as "uninstalled" before its theme file loads.
  useEffect(() => {
    if (!userThemesLoaded) return;
    // Check allThemesInternal (includes _preview) not allThemes (filters it out) —
    // otherwise the fallback would treat _preview as "uninstalled" and reset to
    // DEFAULT, silently undoing every theme-builder preview activation.
    if (!allThemesInternal.find(t => t.slug === activeSlug)) {
      // The install's own default (final review F1): an existing install falls back to Midnight, as it always did.
      setActiveSlug(installDefault);
      try { localStorage.setItem(STORAGE_KEY, installDefault); } catch {}
      // A refresh after a reconnect is never a choice: it must not overwrite the saved theme for every screen (sync-fix3 review).
      if (!reconnectRefreshing.current) persistAppearance({ theme: installDefault });
    }
  }, [allThemesInternal, activeSlug, userThemesLoaded, installDefault]);

  // Re-read all user themes from disk. Exposed so install/uninstall flows
  // can refresh the list; the active-theme fallback effect (above) uses the
  // refreshed list to reset to the default if the user just uninstalled the
  // theme they had applied.
  // WHY (2026-10-01, one-core R5-2): the theme list is read asynchronously; when the provider is
  // gone before the read finishes, setting state afterwards ran against a torn-down window and
  // surfaced as an unhandled error in a full-suite run (app-welcome-back-gating.test.tsx).
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reloadUserThemes = useCallback(async (opts?: { keepOnFailure?: boolean }) => {
    try {
      const claude = (window as any).claude;
      if (!claude?.theme?.list) { if (alive.current) setUserThemesLoaded(true); return; }
      const slugs: string[] = await claude.theme.list();
      const loaded: LoadedTheme[] = [];
      const failed: string[] = [];
      for (const slug of slugs) {
        try {
          const raw = await claude.theme.readFile(slug);
          const theme = validateTheme(JSON.parse(raw));
          const source = (theme as any).source === 'community' ? 'community' as const : 'user' as const;
          loaded.push(resolveAllAssetPaths({ ...theme, source }));
        } catch (e) {
          console.warn(`[ThemeProvider] Failed to load user theme "${slug}":`, e);
          failed.push(slug);
        }
      }
      if (!alive.current) return;
      // WHY (sync-fix3 review): a reconnect is exactly when a file read is likely to fail, and replacing the list without the active theme
      // would send it to the "uninstalled" fallback. On a refresh, a theme whose read failed keeps its old definition, and a builder preview stays.
      if (opts?.keepOnFailure) {
        setUserThemes((prev) => [...loaded, ...prev.filter((t) => failed.includes(t.slug) || t.slug === '_preview')]);
      } else setUserThemes(loaded);
      setUserThemesLoaded(true);
    } catch {
      if (alive.current) setUserThemesLoaded(true); // Mark loaded even on error so fallback can run
    }
  }, []);

  // Initial load on mount
  useEffect(() => { reloadUserThemes(); }, [reloadUserThemes]);

  // Load appearance preferences from disk (source of truth) on mount, and again after a remote reconnect.
  // WHY a callback that reads the generation when it RUNS (sync-fix3): the same body now serves the mount and a reconnect, and a choice the
  // user makes while the read is in flight must still win over what the read brings back.
  const loadAppearance = useCallback(async (startedAt?: number) => {
    const generation = startedAt ?? selectionGeneration.current;
    {
      try {
        const claude = (window as any).claude;
        if (!claude?.appearance?.get) return;
        const prefs = await claude.appearance.get();
        if (!prefs) return; // First launch — no file yet, keep localStorage/defaults

        // WHY (final review F1): the host's record of which default this install is on. With no theme
        // ever chosen (none in the file, none in this screen's storage), the install's default is shown —
        // without saving it as a choice, so a later default change could still reach a new install.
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
        // Global look overrides (same pattern as theme/cycle). `in`, not truthiness:
        // an empty object is a real answer — "everything back to Theme's choice".
        if ('lookOverrides' in prefs) {
          const look = parseLookOverrides(prefs.lookOverrides);
          setLookOverridesState(look);
          try { localStorage.setItem(LOOK_OVERRIDES_KEY, JSON.stringify(look)); } catch {}
        }
      } catch {}
    }
  }, [applyIncomingTheme]);
  useEffect(() => { void loadAppearance(); }, [loadAppearance]);

  // WHY (sync-fix3): `appearance:sync` and `theme:reload` are one-shot pushes, so a phone that was asleep when another screen changed the theme (or
  // when a theme was installed on the computer) kept the old look until a full page reload. After a reconnect: re-read the installed themes
  // first (a newly installed one must exist before the chosen slug is looked up), then the saved appearance.
  useOnRemoteReconnect(() => {
    // The generation is taken BEFORE the theme reload, so a theme picked while it runs wins over the saved one read afterwards.
    const startedAt = selectionGeneration.current;
    reconnectRefreshing.current = true;
    void reloadUserThemes({ keepOnFailure: true }).then(() => loadAppearance(startedAt)).finally(() => { setTimeout(() => { reconnectRefreshing.current = false; }, 100); });
  });

  // Listen for cross-window appearance broadcasts from peer windows. The
  // source window already persisted to disk, so we only update in-memory
  // state + localStorage here. No re-broadcast — that would bounce forever.
  useEffect(() => {
    const onSync = (window as any).claude?.appearance?.onSync;
    if (typeof onSync !== 'function') return;
    const unsub = onSync((prefs: any) => {
      if (!prefs || typeof prefs !== 'object') return;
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
        // WHY: a peer's edit is newer than our throttled, not-yet-written one
        // (the peer persists the whole object itself), so writing ours later
        // would put an older value on disk.
        pendingLookWrite.current = null;
        const look = parseLookOverrides(prefs.lookOverrides);
        setLookOverridesState(look);
        try { localStorage.setItem(LOOK_OVERRIDES_KEY, JSON.stringify(look)); } catch {}
      }
    });
    return () => { try { unsub?.(); } catch {} };
  }, [applyIncomingTheme]);

  // Track the slug the user had before preview auto-switch
  const [prePreviewSlug, setPrePreviewSlug] = useState<string | null>(null);

  // Initial-load auto-switch to _preview.
  // Without this, a _preview folder that exists BEFORE the app starts (e.g. user
  // restarted mid-theme-build, or chokidar's `ignoreInitial: true` skipped the
  // add event because files settled before the watcher mounted) loads into
  // userThemes but never activates — theme-builder appears to "silently fail."
  // Runs once after initial theme load completes. Does NOT persist to
  // localStorage/appearance — preview is ephemeral; deleting the folder reverts.
  useEffect(() => {
    if (!userThemesLoaded) return;
    if (activeSlug === PREVIEW_SLUG) return; // localStorage shouldn't hold this, but guard anyway
    if (!userThemes.some(t => t.slug === PREVIEW_SLUG)) return;
    setPrePreviewSlug(p => p ?? activeSlug);
    setActiveSlug(PREVIEW_SLUG);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userThemesLoaded]);

  // Listen for hot-reload signal from main process
  useEffect(() => {
    const claude = (window as any).claude;
    if (!claude?.theme?.onReload) return;
    const cleanup = claude.theme.onReload((slug: string) => {
      claude.theme.readFile(slug).then((raw: string) => {
        try {
          const theme = validateTheme(JSON.parse(raw));
          const source = (theme as any).source === 'community' ? 'community' as const : 'user' as const;
          const loaded: LoadedTheme = resolveAllAssetPaths({ ...theme, source });
          // Dir name and manifest.slug must match — renderer keys activeSlug on dir
          // name but resolves the active theme by .slug. A mismatch silently falls
          // back to the built-in default theme. Warn loudly to catch theme-builder
          // footguns during authoring.
          if (theme.slug !== slug) {
            console.warn(
              `[ThemeProvider] Slug mismatch for theme dir "${slug}": manifest.slug is "${theme.slug}". ` +
              `The app keys activeSlug on the directory name — this theme will silently fall back to the default.`
            );
          }
          setUserThemes(prev => {
            const idx = prev.findIndex(t => t.slug === slug);
            if (idx >= 0) { const next = [...prev]; next[idx] = loaded; return next; }
            return [...prev, loaded];
          });

          if (slug === PREVIEW_SLUG) {
            // Auto-switch to preview theme, remembering previous
            setActiveSlug(prev => {
              setPrePreviewSlug(p => p ?? prev); // only save if not already previewing
              return slug;
            });
          } else {
            // Only switch to the reloaded theme if the user is already viewing it
            setActiveSlug(prev => {
              if (prev !== slug) return prev;
              try { localStorage.setItem(STORAGE_KEY, slug); } catch {}
              return slug;
            });
          }
        } catch (e) {
          console.warn(`[ThemeProvider] Hot-reload failed for "${slug}":`, e);
        }
      }).catch(() => {
        // readFile failed — theme was likely deleted
        if (slug === PREVIEW_SLUG) {
          // Preview theme removed — revert to pre-preview theme
          setUserThemes(prev => prev.filter(t => t.slug !== PREVIEW_SLUG));
          setActiveSlug(prev => {
            if (prev !== PREVIEW_SLUG) return prev;
            const revert = prePreviewSlug ?? installDefaultRef.current;
            setPrePreviewSlug(null);
            try { localStorage.setItem(STORAGE_KEY, revert); } catch {}
            persistAppearance({ theme: revert });
            return revert;
          });
        }
      });
    });
    return cleanup;
  }, [prePreviewSlug]);

  // Apply theme to DOM whenever active theme or reduced-effects changes
  useEffect(() => {
    // WHY a remote client gets the COLOURS and not the background: a theme's wallpaper and
    // pattern are files on the computer that owns the theme, so their paths mean nothing in
    // a phone browser — it would ask its own origin for them and get nothing. Dropping
    // `background` also turns the glass knobs off (blur defaults to 0, opacity to 1), which
    // is what Destin asked for: "not full backgrounds or glass effects yet, but basic
    // theme/color tokens" (2026-09-10). Tokens and shape still apply, so a phone paired to
    // this computer looks like this computer.
    applyThemeToDom(
      !getCapabilities().themePictures ? { ...activeTheme, background: undefined } : activeTheme,
      reducedEffects,
    );
    applyHighlightTheme(activeTheme.dark);

    // Hot-swap the Electron window + dock icon. Guarded via optional chaining —
    // the Android WebView shim deliberately omits window.* (launcher icons can't
    // be swapped at runtime), so this is a no-op there.
    // A theme that declares its own appIcon sends its whole icon bundle (app icon, Windows .ico,
    // Mac glass version, tray icons — shared/theme-icons.ts); every other theme sends null, which
    // main resets to the app's own icons.
    // WHY no theme tint (2026-09-10): the tint redrew the retired "YC" terminal
    // square, so once the mascot icon shipped the taskbar would swap from the new
    // icon back to the old one the moment the app opened. Theme-matched icons drawn
    // from the mascot are a parked item in the workspace's themes roadmap.
    const anyWin = window as unknown as { claude?: { window?: { setIcon?: (set: ThemeIconSet | null) => Promise<void> } } };
    const setIconFn = anyWin.claude?.window?.setIcon;
    if (setIconFn) {
      setIconFn(themeIconSet(activeTheme)).catch(() => {});
    }

    // Sync font state: use theme's declared font, or fall back to default.
    // WHY: `applyThemeFont` was imported but never called — the half-finished
    // part of the theme-fonts feature. It handles Google Fonts <link> injection
    // AND sets --font-sans/--font-mono, so a theme with a `font` block now
    // actually loads its typeface instead of only updating React state.
    if (activeTheme.font?.family) {
      setFontState(activeTheme.font.family);
      applyThemeFont(activeTheme.font);
    } else {
      setFontState(DEFAULT_FONT_FAMILY);
      applyThemeFont(undefined); // clears any previously injected Google Font link
      applyFont(DEFAULT_FONT_FAMILY);
    }
    // WHY (2026-09-16 A2 review): a consumer that reads the theme back OUT of the
    // DOM (getComputedStyle — the session strip's pill font and reveal window)
    // cannot key on `theme`: its layout effect runs in the same commit, BEFORE
    // this passive effect has written the theme, so it would read the outgoing
    // theme. This counter moves one render after the DOM is current, so an
    // effect keyed on it reads the theme that is actually applied.
    setThemeApplied((n) => n + 1);
  }, [activeTheme, reducedEffects]);

  const setTheme = useCallback((slug: string) => {
    selectionGeneration.current++;
    setActiveSlug(slug);
    try { localStorage.setItem(STORAGE_KEY, slug); } catch {}
    if (slug !== PREVIEW_SLUG) persistAppearance({ theme: slug });
  }, []);

  const setCycleList = useCallback((list: string[]) => {
    // An emptied list falls back to this install's own default cycle (final review F1).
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

  // WHY an <html> attribute (present = OFF): pages, the page pane and Office all already watch <html>'s attributes, so the
  // switch reaches every open page live with no new prop, IPC or per-page storage (page-theme.ts → paneIsGlass).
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

  // Task 5.1: setter for per-turn metadata strip. Mirrors setShowTimestamps —
  // localStorage + disk persistence; empty deps array because persistAppearance
  // is module-scope and setShowTurnMetadataState is a stable React setter.
  const setShowTurnMetadata = useCallback((v: boolean) => {
    setShowTurnMetadataState(v);
    try { localStorage.setItem(SHOW_TURN_METADATA_KEY, v ? '1' : '0'); } catch {}
    persistAppearance({ showTurnMetadata: v });
  }, []);

  // Toggle for "Show deleted" in artifact surfaces. Persists across reloads
  // and syncs to peer windows (same pattern as the other appearance prefs).
  const setShowDeletedArtifacts = useCallback((v: boolean) => {
    setShowDeletedArtifactsState(v);
    try { localStorage.setItem(SHOW_DELETED_ARTIFACTS_KEY, v ? '1' : '0'); } catch {}
    persistAppearance({ showDeletedArtifacts: v });
  }, []);

  // StatusBar context pill: percentage vs absolute token counts. Persists across
  // reloads and syncs to peer windows (same pattern as the prefs above).
  const setContextDisplay = useCallback((v: ContextDisplay) => {
    setContextDisplayState(v);
    try { localStorage.setItem(CONTEXT_DISPLAY_KEY, v); } catch {}
    persistAppearance({ contextDisplay: v });
  }, []);

  // One global set, persisted whole (disk merges top-level keys, so a partial
  // object would leave a cleared field behind).
  //
  // WHY the disk write is throttled (perf B11, 2026-09-24, carried over from the
  // per-theme glass sliders this replaced): a Look slider calls this on EVERY tick
  // of a drag, and `appearance:set` does a blocking read-merge-write of
  // appearance.json on the main process — which freezes every window for each
  // tick. The on-screen change (state, localStorage and the live broadcast to
  // other windows) stays per-tick and instant; only the disk write waits, at most
  // once per LOOK_PERSIST_MS, always carrying the LATEST value, and is flushed at
  // once on unmount / window close so the final position is never lost.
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
    // Trailing throttle: the first tick arms the timer, later ticks only
    // replace the pending value, so a long drag writes every ~300 ms.
    if (lookWriteTimer.current === null) {
      lookWriteTimer.current = setTimeout(flushLookWrite, LOOK_PERSIST_MS);
    }
  }, [flushLookWrite]);
  // WHY: a window closed (or the provider unmounted) mid-throttle must still
  // write the last value. pagehide covers closes where beforeunload is skipped.
  useEffect(() => {
    window.addEventListener('beforeunload', flushLookWrite);
    window.addEventListener('pagehide', flushLookWrite);
    return () => {
      window.removeEventListener('beforeunload', flushLookWrite);
      window.removeEventListener('pagehide', flushLookWrite);
      flushLookWrite();
    };
  }, [flushLookWrite]);

  const cycleTheme = useCallback(() => {
    // WHY: cycling (including leaving preview) is a newer choice than an in-flight peer read.
    selectionGeneration.current++;
    setActiveSlug(prev => {
      // If currently previewing, exit preview and cycle from the pre-preview theme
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
    cycleList, setCycleList, font,
    reducedEffects, setReducedEffects, pagesSeeThrough, setPagesSeeThrough, themeApplied,
    showTimestamps, setShowTimestamps,
    showTurnMetadata, setShowTurnMetadata,
    showDeletedArtifacts, setShowDeletedArtifacts,
    contextDisplay, setContextDisplay,
    drawerWidth, setDrawerWidth, resetDrawerWidth,
    gamePaneWidth, setGamePaneWidth, resetGamePaneWidth, applyGameDefaultWidth,
    allThemes, activeTheme, bgStyle, patternStyle,
    lookOverrides, setLookOverrides, reloadUserThemes,
  }), [activeSlug, setTheme, cycleTheme, cycleList, setCycleList, font,
       reducedEffects, setReducedEffects, pagesSeeThrough, setPagesSeeThrough, themeApplied, showTimestamps, setShowTimestamps,
       showTurnMetadata, setShowTurnMetadata,
       showDeletedArtifacts, setShowDeletedArtifacts,
       contextDisplay, setContextDisplay,
       // drawerWidth/gamePaneWidth are the only width deps — the setters are recreated per
       // render but close over nothing stale (clamp reads window at call time),
       // so listing them would defeat the memo for no correctness gain.
       drawerWidth, gamePaneWidth,
       allThemes, activeTheme, bgStyle, patternStyle, lookOverrides, setLookOverrides, reloadUserThemes]);

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() { return useContext(ThemeContext); }
