// Workbench-mode detection for production components with a dev-only branch. Separate from
// platform.ts because tests mock that with a fixed factory. Keyed on the URL (every
// workbench document carries ?mode=workbench; the mock's globals arrive too late), and DEV
// is literal false in production, so these branches compile away.

declare const __SHOOT__: boolean;

/** True in ANY workbench document, including the PRODUCTION site build (the landing page's
*  demo). Use this for anything that must not happen there, such as asking for the mic:
*  `isWorkbenchMode` compiles to false in production. Mirrors index.tsx's boot condition. */
export function isWorkbenchDocument(): boolean {
  // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
  const enabled = import.meta.env.DEV || import.meta.env.VITE_WORKBENCH === '1';
  if (!enabled) return false;
  if (typeof location === 'undefined') return false;
  return new URLSearchParams(location.search).get('mode') === 'workbench';
}

/** True only inside the UI Workbench (`bash scripts/run-workbench.sh`). */
export function isWorkbenchMode(): boolean {
  // `__SHOOT__` too: the photo-only build needs these screens. It is false in the app and demo.
  // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
  if (!(import.meta.env.DEV || (typeof __SHOOT__ !== 'undefined' && __SHOOT__))) return false;
  if (typeof location === 'undefined') return false;
  return new URLSearchParams(location.search).get('mode') === 'workbench';
}

/** Terminal backing variants, kept to re-shoot comparisons; the shipped form lives in
*  theme-engine.ts (`computeTerminalSurface`). `today` = no override; `legacy`/`scrim` =
*  `--canvas` xterm at 0.6/0.85; `solid90`/`solid100` = opaque `--panel` at 0.9/1. Solids keep
*  xterm opaque: `allowTransparency` paints a black cell behind every dim glyph and costs perf. */
export type TerminalBacking = 'today' | 'legacy' | 'scrim' | 'solid90' | 'solid100';

/** `?modelLoading=reading|finishing|timed|unloaded|1`: loading strip review states. */
export function workbenchModelLoading(): string | null {
  if (!isWorkbenchMode()) return null;
  return new URLSearchParams(location.search).get('modelLoading');
}

/** Queue review only; nothing is really delivered. */
export function workbenchQueuePreview(): string | null {
  if (!isWorkbenchMode()) return null;
  return new URLSearchParams(location.search).get('queuePreview');
}

const TERMINAL_BACKINGS: ReadonlyArray<TerminalBacking> = ['today', 'legacy', 'scrim', 'solid90', 'solid100'];

/** Anything unrecognised is `today`. */
export function workbenchTerminalBacking(): TerminalBacking {
  if (!isWorkbenchMode()) return 'today';
  const raw = new URLSearchParams(location.search).get('termBacking') ?? 'today';
  return (TERMINAL_BACKINGS as readonly string[]).includes(raw) ? (raw as TerminalBacking) : 'today';
}

/** Per-variant knobs for TerminalView: grid opacity and the token xterm paints. */
export const TERMINAL_BACKING_STYLE: Record<Exclude<TerminalBacking, 'today'>, {
  xtermOpacity: number;
  xtermBackground: 'canvas' | 'panel';
}> = {
  legacy: { xtermOpacity: 0.6, xtermBackground: 'canvas' },
  scrim: { xtermOpacity: 0.85, xtermBackground: 'canvas' },
  solid90: { xtermOpacity: 0.9, xtermBackground: 'panel' },
  solid100: { xtermOpacity: 1, xtermBackground: 'panel' },
};

/** `?screenFrame=` variants for how Pages/Project panes sit on a wallpaper: `cards` (ships),
*  `sheet`, `rail`, `bleed`. CSS: globals.css "Screens in floating chrome". */
export type ScreenFrame = 'cards' | 'sheet' | 'rail' | 'bleed';

const SCREEN_FRAMES: ReadonlyArray<ScreenFrame> = ['cards', 'sheet', 'rail', 'bleed'];

/** Anything unrecognised is `cards`. */
export function workbenchScreenFrame(): ScreenFrame {
  if (!isWorkbenchMode()) return 'cards';
  const raw = new URLSearchParams(location.search).get('screenFrame') ?? 'cards';
  return (SCREEN_FRAMES as readonly string[]).includes(raw) ? (raw as ScreenFrame) : 'cards';
}

/** Whether an open page's assistant starts open, for pictures (pages-finish step 3). It floats over the
 *  page's bottom right on every screen (round 3: Destin picked floating on a computer, and asked for it on
 *  a phone), hidden behind a round chat button there. `?pageChat=open` opens it on load; without it, or
 *  outside the workbench, it starts closed (the button alone). */
export function workbenchPageChat(): { openOnLoad: boolean } {
  if (!isWorkbenchMode()) return { openOnLoad: false };
  return { openOnLoad: new URLSearchParams(location.search).get('pageChat') === 'open' };
}

/** The page's earlier versions, for pictures (pages-finish step 3, the Undo round: Destin picked a Versions list
 *  in the chat's header over Undo under each reply, and asked for it to work "like any other typical version history
 *  menu", any version put back). `?pageVersions=open` opens the list on load; outside the workbench it starts shut. */
export function workbenchPageVersionsOpen(): boolean {
  if (!isWorkbenchMode()) return false;
  return new URLSearchParams(location.search).get('pageVersions') === 'open';
}

/** `?chrome=float`: review a chrome layout on any theme without editing its manifest; null =
*  the theme's own. String literals: this module must not import the theme layer. */
export type ChromeStyleOverride = 'default' | 'floating' | 'float';

const CHROME_STYLE_OVERRIDES: ReadonlyArray<ChromeStyleOverride> = ['default', 'floating', 'float'];

export function workbenchChromeStyle(): ChromeStyleOverride | null {
  if (!isWorkbenchMode()) return null;
  const raw = new URLSearchParams(location.search).get('chrome');
  return (CHROME_STYLE_OVERRIDES as readonly string[]).includes(raw ?? '')
    ? (raw as ChromeStyleOverride)
    : null;
}

/** `?backupChip=1`: draws the status-bar backup chip while its shipping switch is off. */
export function workbenchBackupChip(): boolean {
  if (!isWorkbenchMode()) return false;
  return new URLSearchParams(location.search).get('backupChip') === '1';
}

/** `?liked=1`: a theme page opens liked (the practice backend has no per-user like). */
export function workbenchThemeLiked(): boolean {
  if (!isWorkbenchMode()) return false;
  return new URLSearchParams(location.search).get('liked') === '1';
}


/** `?friendsOpen=1` opens the folded friends card; `?network=offline` fakes no network. */
export function workbenchFriendsOpen(): boolean {
  if (!isWorkbenchMode()) return false;
  return new URLSearchParams(location.search).get('friendsOpen') === '1';
}
export function workbenchNetworkOffline(): boolean {
  if (!isWorkbenchMode()) return false;
  return new URLSearchParams(location.search).get('network') === 'offline';
}

/** `?reduced=1` starts with Reduced effects on. */
export function workbenchReducedEffects(): boolean {
  if (!isWorkbenchMode()) return false;
  return new URLSearchParams(location.search).get('reduced') === '1';
}
