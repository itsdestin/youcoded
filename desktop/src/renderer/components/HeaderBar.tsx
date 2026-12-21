import { guardDirtyEditor } from './artifact-views/dirty-editor-guard';
import type { StartAnswer } from '../state/agy-notice';
import BrowserHeaderButton from './browser/BrowserHeaderButton';
import React, { useRef, useLayoutEffect, useEffect, useState } from 'react';
import { GamepadIcon } from './Icons';
import SessionStrip from './SessionStrip';
import type { SessionStatusColor } from './StatusDot';
import type { SessionProvider } from '../../shared/types';
import { isClaudeCode } from '../../shared/session-capabilities';
import { getCapabilities, isAndroid, isRemoteMode } from '../platform';
import { fingerSized } from '../device';   // device.ts: touch screen or narrow window
// Artifact drawer trigger — reads session artifact count for the badge.
import { useArtifactSelector, useArtifactDispatch } from '../state/ArtifactContext';
import { ScreenMenuGlyph, type MenuGlyph, ScreenMenuFooter } from './OverflowMenu';
import { usePhoneLayout } from '../hooks/use-phone-layout';
import { SessionLights } from './header/phone-session-menu';
import { isPastTabId } from '../state/past-chat-reader';
import NarrowViewToggle from './NarrowViewToggle';
import WideViewToggle from './WideViewToggle';
import { useArtifactCount } from '../hooks/useArtifactCount';
import { useWallpaperHeaderInk } from '../hooks/use-wallpaper-header-ink';
import { Tooltip } from './ui';
import { ON_INSET_CONTROL, HEADER_ICON_BUTTON } from './header/control-states';
import { FOCUS_RING } from './ui/Button';
import { PagesButton, PinnedPageButtons } from './pages/PagesButton';

// Phone bar, the ☰ + name button. 2026-12-09 (Destin: "i want the text to better look like its part of/similar to
// the 3-line menu, then the dots below. slightly reduce gap between 3-line and text, then make text and 3-liine look
// more aligned/balanced"; of four drawn looks he picked "smalls"): the ☰ and the name share one line, the dots sit
// under the name, and the ☰ is drawn in the name's colour as tall as its small letters, standing on the same line
// like one more letter. glyph: width, height and bar thickness in px; shift: px down from the middle of the name's
// line, so the ☰'s bottom bar sits on the letters' baseline (measured in the practice app's phone pictures).
const PHONE_LOOK: { glyph: MenuGlyph; shift: number } = { glyph: { w: 11, h: 7.5, stroke: 1.5, tone: 'name' }, shift: 0.5 };
// 7px from the ☰ to the name: "slightly reduce" from about 11px.
const PHONE_GLYPH_GAP = 7;
// The dots' lift under the name. Destin picked the closest of three on 2026-12-08 ("tight"): 6px was "too close",
// the 12-07 spacing too far.
const PHONE_DOTS_DROP = -4;
import { ProjectsIcon } from './screen-icons';
import ErrorBoundary from './ErrorBoundary';

const isMac = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

/** Custom window caption buttons for Windows + Linux desktop. The Electron
 *  BrowserWindow is frameless (`frame: false`) on BOTH — so without these the
 *  window has no minimize/maximize/close at all. macOS uses native traffic
 *  lights, Android has no OS window chrome, remote runs in a browser tab.
 *
 *  Fix: this was gated to `navigator.platform === 'Win32'`, which left Linux
 *  (`navigator.platform` is e.g. `Linux x86_64`) with zero window controls on
 *  a frameless window. Gate on "desktop and not macOS" instead. */
// A FUNCTION, not a module constant: remote mode is declared when the phone's
// connection authenticates, long after this module loaded, so a constant read
// 'local' for ever and a phone browser got Minimize / Maximize / Close buttons
// that squeezed the conversation name to one letter (tester U10, 2026-09-10).
// R4-1: `nativeWindows` capability replaces `!isAndroid() && !isRemoteMode()`: only the computer's own window has caption buttons.
export const showCaptionButtons = () => typeof navigator !== 'undefined'
  && !isMac
  && getCapabilities().nativeWindows;

/** Toggle sits on the opposite side of the OS window-control buttons
 *  so the header is balanced. macOS traffic lights live on the left,
 *  so the toggle goes right. Windows/Linux window controls live on
 *  the right, so the toggle goes left. Android has no OS window
 *  controls in-app, so the toggle goes right (matches Mac placement
 *  — don't let the Linux-based navigator.platform pull it left). */
const toggleOnLeft = typeof navigator !== 'undefined'
  && !navigator.platform.startsWith('Mac')
  && !isAndroid();

/** Exported for the Pages view's own frame (PageHost.tsx), which keeps the
 *  window buttons where the app's header keeps them. */
export function CaptionButtons() {
  const claude = (window as any).claude;
  // Android has no OS window controls in-app. A RENDER-time check is needed on
  // top of the bridge check: the workbench declares `__PLATFORM__` only after the
  // module graph has loaded (index.tsx imports App statically, installMock runs
  // later), so import-time constants like `toggleOnLeft` above can't see
  // `?platform=android` — and the workbench bridge does expose `window` (getId).
  // On real Android `__PLATFORM__` is set before any import, so this only narrows.
  if (!claude?.window || isAndroid()) return null;

  const btnClass = `px-2 py-1 rounded-[var(--radius-toggle)] flex items-center justify-center ${ON_INSET_CONTROL}`;

  return (
    // `caption-buttons`: float chrome drops this shared pill and gives each of
    // the three its own chip (styles/float-chrome.css).
    <div className="caption-buttons flex bg-inset rounded-md p-0.5 gap-0.5">
      {/* Placement "bottom": these sit in the very top row of the window, where
          there is no room above them for a hint. */}
      <Tooltip text="Minimize" placement="bottom">
        <button className={btnClass} onClick={() => claude.window.minimize()}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 10 10"><rect fill="currentColor" y="5" width="10" height="1" /></svg>
        </button>
      </Tooltip>
      <Tooltip text="Maximize" placement="bottom">
        <button className={btnClass} onClick={() => claude.window.maximize()}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2"><rect x="1" y="1" width="8" height="8" /></svg>
        </button>
      </Tooltip>
      <Tooltip text="Close" placement="bottom">
        <button className={`${btnClass} hover:!bg-red-500 hover:!text-white active:!bg-red-600 active:!text-white`} onClick={() => claude.window.close()}>
          <svg className="w-3.5 h-3.5" viewBox="0 0 10 10" stroke="currentColor" strokeWidth="1.4"><line x1="1" y1="1" x2="9" y2="9" /><line x1="9" y1="1" x2="1" y2="9" /></svg>
        </button>
      </Tooltip>
    </div>
  );
}

/** macOS-only sibling of <CaptionButtons>. Paints a bg-inset pill at the
 *  spot where the OS renders the native traffic-light cluster, and also
 *  tells Electron to reposition those native lights so they sit centered
 *  inside the pill — giving Mac the same "buttons in a container" visual as
 *  the Windows caption buttons. Does nothing on non-Mac / Android / remote.
 *
 *  A ResizeObserver on .header-bar keeps both the pill size and the native
 *  light position in sync as the header height / window left-edge / chrome
 *  style changes. A MutationObserver on body's data-chrome-style / -header-style
 *  attrs covers the case where chrome radius changes without a size change. */
export function MacTrafficLights({ headerRef }: { headerRef: React.RefObject<HTMLDivElement | null> }) {
  const pillRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!isMac) return;
    const header = headerRef.current;
    if (!header) return;
    const setPos = (window as any).claude?.window?.setTrafficLightPosition as
      | ((pos: { x: number; y: number } | null) => void)
      | undefined;
    if (!setPos) return;

    // Apple's traffic-light cluster dimensions. 3 circles × 12px + 2 gaps × 8px.
    const LIGHT_GROUP_W = 52;
    const LIGHT_GROUP_H = 14;
    // Pill padding around the lights — matches the visual weight of the
    // Windows caption container (which wraps buttons with p-0.5 + py-1 px-2).
    const PILL_PAD_X = 8;
    const PILL_PAD_Y = 4;

    const update = () => {
      const headerHidden = document.body.getAttribute('data-header-style') === 'hidden';
      const rect = header.getBoundingClientRect();
      const pill = pillRef.current;
      // Not painted yet, or header hidden — reset to OS default and hide pill.
      if (headerHidden || rect.height < 10) {
        setPos(null);
        if (pill) pill.style.display = 'none';
        return;
      }
      const chrome = document.body.getAttribute('data-chrome-style');
      // Floating chrome rounds the top-left corner with --radius-lg; nudge the
      // lights past it. Solid chrome sits flush, so 8px from the header's left
      // edge matches Apple's default.
      const cornerClearance = chrome === 'floating' ? 12 : 0;
      const xWindow = Math.round(rect.left + 8 + cornerClearance);
      const yWindow = Math.round(rect.top + (rect.height - LIGHT_GROUP_H) / 2);
      setPos({ x: xWindow, y: yWindow });

      if (pill) {
        pill.style.display = 'block';
        // Pill coords are relative to .header-bar (its positioned ancestor).
        pill.style.left = `${xWindow - rect.left - PILL_PAD_X}px`;
        pill.style.top = `${yWindow - rect.top - PILL_PAD_Y}px`;
        pill.style.width = `${LIGHT_GROUP_W + 2 * PILL_PAD_X}px`;
        pill.style.height = `${LIGHT_GROUP_H + 2 * PILL_PAD_Y}px`;
      }
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(header);
    // Chrome / header-style attribute changes can alter padding/margin/radius
    // without changing header size — e.g. switching radius only. Watch for them.
    const mo = new MutationObserver(update);
    mo.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-chrome-style', 'data-header-style'],
    });
    // Window move on screen changes rect.left/top without firing ResizeObserver
    // (size didn't change), so lights would drift. Re-measure on window resize
    // and on fullscreen toggle (which Electron relays via onFullscreenChanged).
    //
    // Perf: rAF-coalesced because `window.resize` is not frame-batched — on
    // Wayland it fires once per compositor configure during a drag-resize, and
    // each call measured + setState'd in the window where the compositor is
    // waiting for our new-size frame. The ResizeObserver above is already
    // frame-batched by the browser, so it calls `update` directly.
    let rafId: number | null = null;
    const updateOnFrame = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        update();
      });
    };
    window.addEventListener('resize', updateOnFrame);
    const offFullscreen = (window as any).claude?.window?.onFullscreenChanged?.(() => update());

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener('resize', updateOnFrame);
      offFullscreen?.();
    };
  }, [headerRef]);

  if (!isMac) return null;
  return (
    <div
      ref={pillRef}
      aria-hidden
      // pointer-events-none so clicks pass through to the OS-rendered native
      // traffic lights that paint on top. The pill is purely decorative.
      className="absolute bg-inset rounded-md pointer-events-none"
      style={{ display: 'none' }}
    />
  );
}

interface SessionEntry {
  id: string;
  name: string;
  cwd: string;
  permissionMode: string;
  /** Runtime backend — mirrors SessionInfo.provider. */
  provider?: SessionProvider;
  /** Native preset and model — mirror SessionInfo; SessionStrip's All Sessions
   *  menu shows them under the name ("YouCoded Coder · DeepSeek R1"). */
  harnessId?: string;
  model?: string;
  /** provider='shell' only — the shell that was spawned, so the All Sessions
   *  menu can read "Terminal · fish" instead of a Claude Code label. */
  shellName?: string;
}


interface Props {
  sessions: SessionEntry[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  // Passed straight through to SessionStrip — the trailing `preset?` (native
  // harness preset id) must be in the type or a forwarding drift goes unnoticed
  // (bivariance lets a shorter signature compile). Matches SessionStrip's prop.
  onCreateSession: (cwd: string, dangerous: boolean, model: string, provider?: import('./RuntimeBinding').Runtime, launchInNewWindow?: boolean, binding?: { providerId: string; modelId: string }, preset?: string) => void | Promise<StartAnswer>;
  onCloseSession: (id: string, name?: string) => void;
  viewMode: 'chat' | 'terminal';
  onToggleView: (mode: 'chat' | 'terminal') => void;
  gamePanelOpen: boolean;
  onToggleGamePanel: () => void;
  gameConnected: boolean;
  challengePending: boolean;
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  sessionStatuses?: Map<string, SessionStatusColor>;
  // WHY: `onResumeSession` removed — HeaderBar accepted it but never called it.
  // Resuming is owned by ResumeBrowser, opened via `onOpenResumeBrowser` below.
  // App.tsx was still passing it through; that call site is updated too.
  onOpenResumeBrowser: () => void;
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  defaultModel?: string;
  /** The saved default across every provider (Assistant settings). Passed
   *  through, like the rest of these — this bar has no form of its own. */
  defaultStartModel?: import('./model/ModelPicker').ModelChoice;
  defaultSkipPermissions?: boolean;
  defaultProjectFolder?: string;
  windowDirectory?: any;
  myWindowId?: number | null;
}

/** Projects button — always visible (projects are persistent, not session-local).
 *  Opens ProjectView as a full-screen overlay via PROJECT_VIEW_OPENED dispatch.
 *  HeaderBar must always render inside ArtifactProvider (its only render site,
 *  App.tsx, does) — the artifact hooks need a provider ancestor regardless of
 *  which component calls them. Keeping this in its own small component is just
 *  code organization; SessionStrip now also calls useArtifactDispatch() at its top level. */
/** `active` lights it inside Project View's own band (ScreenBand), where a
 *  second press returns to chat — the same toggle the Pages button has. */
export function ProjectsButton({ active = false }: { active?: boolean } = {}) {
  // Dispatch only: this button never redraws for an artifact state change.
  const dispatch = useArtifactDispatch();
  return (
    <Tooltip text={active ? 'Back to chat' : 'Projects'} placement="bottom">
    <button
      type="button"
      className={`${HEADER_ICON_BUTTON} ${active ? 'text-fg bg-inset' : ''}`}
      onClick={() => dispatch({ type: active ? 'PROJECT_VIEW_CLOSED' : 'PROJECT_VIEW_OPENED' })}
      aria-label="Open projects"
      aria-pressed={active}
    >
      {/* Folder icon — matches the document icon style used by ArtifactDrawerButton.
          Shared with Projects' own band title (screen-icons.tsx). */}
      <ProjectsIcon />
    </button>
    </Tooltip>
  );
}

/** Files-drawer button — isolated so it can safely call the artifact hooks.
 *  Placed inside <ArtifactContext.Provider> (mounted in App.tsx), so the hook
 *  is always in-context when the main app is rendering HeaderBar.
 *  Always rendered (so the drawer is reachable before any files exist); only
 *  the count badge is conditional. (An earlier plan hid the whole button at
 *  zero — that changed; this comment used to say so and was stale.) */
function ArtifactDrawerButton({ activeSessionId, projectRoot, hideCount }: { activeSessionId: string | null; projectRoot?: string; hideCount?: boolean }) {
  const dispatch = useArtifactDispatch();
  // Open/closed is per-session — reflect (and toggle) the ACTIVE session's flag.
  // A narrow selector, so another session's file activity does not redraw it.
  const drawerOpen = useArtifactSelector((s) => (activeSessionId ? (s.drawerOpenBySession[activeSessionId] ?? false) : false));
  // Count logic shared with the narrow overflow menu's "Session files" row.
  const artifactCount = useArtifactCount(activeSessionId, projectRoot);

  // Fix: always show the button so users can open the drawer even before any
  // artifacts exist. The count badge is conditional — hidden when count is 0.
  // Styling mirrors the Connect 4 game-panel toggle exactly: bg-inset outer
  // pill, inner button that fills bg-accent/text-on-accent when its panel
  // is open, text-fg-dim/hover:text-fg-2 otherwise.
  return (
    <div className="bg-inset rounded-md p-0.5">
      {/* "Session files" (Destin, 2026-07-23; was "Session artifacts" from
          2026-07-20). The "Session" qualifier carries the distinction: this is
          ONE session's activity log (including files merely VIEWED via pills),
          as distinct from Project View's project-wide set. */}
      <Tooltip text="Session files" placement="bottom">
      <button
        type="button"
        onClick={() => {
          if (!activeSessionId) return;
          // Closing the drawer can discard a dirty editor draft — route
          // through the artifact host's Save/Discard/Cancel guard (D3).
          guardDirtyEditor(() =>
            dispatch({ type: drawerOpen ? 'DRAWER_CLOSED' : 'DRAWER_OPENED', sessionId: activeSessionId }));
        }}
        className={`px-2 py-1 rounded-[var(--radius-toggle)] transition-colors flex items-center gap-1 ${
          drawerOpen ? 'bg-accent text-on-accent' : ON_INSET_CONTROL
        }`}
        // WHY an explicit name now that `title` is gone: the only text inside
        // this button is the count badge, so the accessible name was the bare
        // number "3" whenever any file was tracked, and fell back to `title`
        // only at zero. Naming it here makes it announce the same thing in both
        // states, and lets the hint be a description rather than the name.
        aria-label="Session files"
      >
        {/* Document icon — SVG matches the style of the settings gear above */}
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
        {/* Count badge — only shown when there are tracked artifacts. Flips to
            bg-on-accent/text-accent while open so it stays legible against the
            now-accent-colored button background. */}
        {/* hideCount: the phone menu alternative's top-right button carries no number (Destin, 2026-11-27). */}
        {artifactCount > 0 && !hideCount && (
          <span className={`text-3xs rounded-full px-1 min-w-3.5 inline-flex items-center justify-center leading-none py-0.5 ${
            drawerOpen ? 'bg-on-accent text-accent' : 'bg-accent text-on-accent'
          }`}>
            {artifactCount}
          </span>
        )}
      </button>
      </Tooltip>
    </div>
  );
}

/** The Settings gear. ONE component for both the session header and the
 *  welcome-screen bare header (P-6, 2026-08-27): Destin asked for the welcome
 *  gear to be byte-identical to the session one, so the class string, badges
 *  and Android hit-size live here and nowhere else. Copying the JSX would let
 *  the two drift on the next tweak. */
export function SettingsGearButton({ settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge }: {
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
}) {
  return (
    <Tooltip text="Settings" placement="bottom">
    <button
      onClick={onToggleSettings}
      className={`relative ${fingerSized() ? 'p-2' : 'p-1'} rounded-sm hover:bg-inset hover:text-fg transition-colors shrink-0 ${FOCUS_RING} ${settingsOpen ? 'text-fg' : 'text-fg-muted'}`}
    >
      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
      </svg>
      {/* Red dot takes precedence over blue remote-connection badge —
          danger-level sync warnings indicate data-loss risk and must be visible. */}
      {settingsDangerBadge && !settingsOpen ? (
        <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-red-500" />
      ) : settingsBadge && !settingsOpen ? (
        <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-blue-500" />
      ) : null}
    </button>
    </Tooltip>
  );
}

// WHY memo (2026-09-16 audit W21): App hands this bar stable handlers now, so an
// unrelated shell state change (a toast, a popup) no longer re-renders it and
// its session strip; a status push still does, through sessionStatuses.
export default React.memo(function HeaderBar({
  sessions, activeSessionId, onSelectSession, onCreateSession, onCloseSession,
  viewMode, onToggleView,
  gamePanelOpen, onToggleGamePanel, gameConnected, challengePending,
  settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, sessionStatuses,
  onOpenResumeBrowser, onReorderSessions,
  defaultModel, defaultStartModel, defaultSkipPermissions, defaultProjectFolder,
  windowDirectory, myWindowId,
}: Props) {
  const headerRef = useRef<HTMLDivElement>(null);
  // WHY: one header-owned sampler also covers late-mounting session dots via inherited CSS vars.
  useWallpaperHeaderInk(headerRef);
  const [showToggleLabels, setShowToggleLabels] = useState(true);

  // WHY the phone layout rule, not the bare width (built 2026-12-06, youcoded-dev
  // docs/archive/design/2026-11-04-narrow-screens/): the phone app at any size and any screen under
  // 640px get the phone bar — ☰ and the chat's name are ONE button at the left that opens the
  // full-screen menu, and Browser and Session files (no number) sit at top right beside the terminal
  // switch. A narrow computer window gets it too (Destin: "honestly maybe this should just use the
  // phone/mobile design"); its own window buttons stay at the far right.
  const narrow = usePhoneLayout();
  // The REMOTE label lives in the pill row under the message box in the phone layout (StatusBar).
  const remoteInPills = narrow;
  const stripApi = useRef<{ openList: () => void; toggleList: () => void; openNewSession: () => void } | null>(null);
  const nameTap = useRef<{ x: number; y: number } | null>(null);
  const overflowProps = {
    activeSessionId,
    projectRoot: sessions.find((s) => s.id === activeSessionId)?.cwd,
    onToggleSettings, settingsBadge, settingsDangerBadge,
    onToggleGamePanel, gamePanelOpen, gameConnected, challengePending,
  };

  // The strip, drawn bare or (lights bar) inside the name stack below.
  // WHY a boundary (iPhone lifecycle fix, webkit-code W2): the session menu crashed the whole app before (SessionStrip.tsx comments).
  const sessionStrip = (
    <ErrorBoundary name="Sessions"><SessionStrip
      sessions={sessions}
      activeSessionId={activeSessionId}
      onSelectSession={onSelectSession}
      onCreateSession={onCreateSession}
      onCloseSession={onCloseSession}
      sessionStatuses={sessionStatuses}
      onOpenResumeBrowser={onOpenResumeBrowser}
      onReorderSessions={onReorderSessions}
      defaultModel={defaultModel}
      defaultStartModel={defaultStartModel}
      defaultSkipPermissions={defaultSkipPermissions}
      defaultProjectFolder={defaultProjectFolder}
      windowDirectory={windowDirectory}
      myWindowId={myWindowId}
      menuApiRef={stripApi}
      drawerFooter={narrow ? <ScreenMenuFooter {...overflowProps} current="sessions" /> : undefined}
    /></ErrorBoundary>
  );

  // Native harness sessions have no PTY — the chat/terminal toggle would show
  // an empty terminal pane. Hide it for them. A shell session is the mirror
  // image: it is nothing BUT a terminal, and switching it to chat would show an
  // empty chat pane, so it has no toggle either.
  const activeSessionProvider = sessions.find(s => s.id === activeSessionId)?.provider;
  // WHY isClaudeCode (was: not native and not shell): the toggle shows a PTY's terminal, and only Claude Code has one a person
  // may look at — Antigravity has no PTY, so an `!==` list would have drawn it an empty terminal. Still hidden for
  // 'native' and 'shell', as master's deny-list did.
  const showToggle = isClaudeCode(activeSessionProvider);
  // WHY not on an inactive chat (Destin, 2026-12-11: "we need to hide the terminal icon in unresumed claude sessions,
  // as it doesnt work until the session is resumed"): there is no terminal until the chat is continued.
  const inactiveChat = isPastTabId(activeSessionId);

  // Measure whether the header has room for the toggle labels. The labels
  // are the first things to drop; below that threshold, flex still has
  // room for the icon-only toggle, gamepad, caption buttons, and the
  // session strip is allowed to pack more aggressively.
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const compute = () => {
      // Empirical: at <560 px total header width, labels cause the strip
      // to lose meaningful room. Above 720 px, labels always fit.
      // Between, choose labels-visible unless the right cluster would
      // be narrower than the session strip's minimum viable width (~180px).
      const w = el.clientWidth;
      setShowToggleLabels(w >= 560);
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Cluster width reservation. A plain `flex-1` split would cap the session
  // strip at ~1/3 of the header even when the side clusters only fill
  // ~160-200px of content. Instead we measure each cluster's natural content
  // width (sum of shrink-0 children — safe because the containers are
  // flex-stretched but their children report intrinsic widths), reserve
  // max(leftNat, rightNat) * CLUSTER_HEADROOM on BOTH sides, and let the
  // center flex-1 wrapper absorb the rest. Symmetric reservations keep the
  // strip window-center-aligned; the headroom multiplier is a visual buffer
  // so clusters don't feel like they're kissing the strip.
  //
  // Measuring *children* (not the container's clientWidth) avoids a feedback
  // loop: our applied width would otherwise feed back into the next
  // measurement. The children are all `shrink-0`, so offsetWidth always
  // reports their intrinsic width.
  const leftClusterRef = useRef<HTMLDivElement>(null);
  const rightClusterRef = useRef<HTMLDivElement>(null);
  const [reservedWidth, setReservedWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    const header = headerRef.current;
    const left = leftClusterRef.current;
    const right = rightClusterRef.current;
    if (!header || !left || !right) return;

    const CLUSTER_HEADROOM = 1.2;   // visual buffer between clusters and strip
    const MIN_STRIP_WIDTH = 180;    // don't starve the strip at narrow widths

    const measureNatural = (el: HTMLElement): number => {
      const children = Array.from(el.children) as HTMLElement[];
      const visible = children.filter(c => c.offsetWidth > 0);
      if (visible.length === 0) return 0;
      const totalW = visible.reduce((sum, c) => sum + c.offsetWidth, 0);
      const gap = parseFloat(window.getComputedStyle(el).columnGap || '0') || 0;
      return totalW + gap * (visible.length - 1);
    };

    const compute = () => {
      const headerW = header.clientWidth;
      if (headerW === 0) return; // not laid out yet
      const natLeft = measureNatural(left);
      const natRight = measureNatural(right);
      const maxNat = Math.max(natLeft, natRight);
      const ideal = maxNat * CLUSTER_HEADROOM;
      // Squeeze the headroom toward 1.0 if the strip would drop below viable
      // width. Never below maxNat itself — the reservation must always cover
      // actual content so the strip can't overpaint the gear (this preserves
      // the "no min-w-0 on left cluster" invariant in a stricter form).
      const cap = Math.max(maxNat, (headerW - MIN_STRIP_WIDTH) / 2);
      const reserved = Math.min(ideal, cap);
      const next = Math.ceil(reserved);
      // 2px dedup dampens sub-pixel jitter during the chat/terminal toggle's
      // label animation; without it RO fires many times across 300ms.
      setReservedWidth(prev =>
        prev != null && Math.abs(prev - next) < 2 ? prev : next,
      );
    };

    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(header);
    ro.observe(left);
    ro.observe(right);
    return () => ro.disconnect();
  }, []);

  // Inline style applied to both clusters. When `reservedWidth` is null
  // (pre-measurement or not-yet-laid-out), we fall back to `flex-1` via
  // className. The width transition smooths the shift that happens when the
  // chat/terminal toggle's active label changes width (Chat=3rem, Term=4.5rem).
  // WHY the phone bar skips the equal reservation: its name starts at the left edge (right after ☰)
  // instead of centring, and in a narrow computer window the right side also carries the window's own
  // buttons, so each side takes only its own width and the name fills what is left between them.
  const ownWidths = narrow;
  const clusterStyle: React.CSSProperties | undefined = ownWidths ? undefined : reservedWidth != null
    ? { flex: '0 0 auto', width: `${reservedWidth}px`, transition: 'width 200ms ease' }
    : undefined;
  const clusterFlexClass = ownWidths ? 'shrink-0 ' : reservedWidth == null ? 'flex-1 ' : '';

  // Narrow swaps the two-segment pill for a single target-view icon button.
  //
  // WHY: the wide toggle owns geometry with the DOM instance that consumes it;
  // crossing the narrow breakpoint now unmounts all readiness and cached
  // endpoints together instead of leaving HeaderBar with stale `measured=true`.
  const toggleElement = narrow
    ? <NarrowViewToggle viewMode={viewMode} onToggleView={onToggleView} />
    : (
      <WideViewToggle
        viewMode={viewMode}
        onToggleView={onToggleView}
        showLabels={showToggleLabels}
      />
    );

  return (
    // select-none: the header is chrome, not highlightable or copyable (Destin,
    // 2026-09-10). A session rename box inside stays editable: globals.css
    // re-enables text fields.
    <div ref={headerRef} className="header-bar flex items-center h-10 px-2 sm:px-3 shrink-0 select-none" style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}>
      {/* Mac-only decorative pill under the native traffic lights. Mirrors the
          bg-inset rounded-md look of <CaptionButtons> on Windows/Linux. */}
      <MacTrafficLights headerRef={headerRef} />
      {/* Left — settings gear + REMOTE badge + (Win/Linux) chat/terminal toggle.
          NOTE: no min-w-0 — left children are all shrink-0; letting this collapse
          would allow SessionStrip to overpaint the gear. When reservedWidth is
          set (measured), width is pinned to `max(left, right) * 1.2` so both
          sides reserve equal space; when unset we fall back to flex-1. */}
      <div
        ref={leftClusterRef}
        className={`header-controls-left ${clusterFlexClass}flex items-center gap-1 sm:gap-2`}
        style={clusterStyle}
      >
        {narrow ? null /* phone layout: ☰ is part of the name button in the middle */ : (
          <SettingsGearButton
            settingsOpen={settingsOpen}
            onToggleSettings={onToggleSettings}
            settingsBadge={settingsBadge}
            settingsDangerBadge={settingsDangerBadge}
          />
        )}
        {/* Pages sits between Settings and Projects (scope §1, 2026-09-15) and
            is permanent; pinned pages follow Projects as their own buttons.
            Wide layouts only; narrow reaches Pages via ||| . */}
        {!narrow && <PagesButton />}
        {/* Projects button — wide layouts only; narrow reaches it via ||| . */}
        {!narrow && <ProjectsButton />}
        {!narrow && <PinnedPageButtons />}
        {isRemoteMode() && !remoteInPills && (
          <Tooltip text="Connected to another computer">
            <span className="text-3xs font-medium px-1.5 py-0.5 rounded-sm bg-blue-500/15 text-fg-2 border border-blue-500/40 shrink-0">
              REMOTE
            </span>
          </Tooltip>
        )}
        {/* Narrow puts the toggle on the RIGHT regardless of platform
            (Destin, 2026-07-20): the left cluster is the ||| menu's home and
            the right cluster is now just the view toggle. */}
        {!narrow && toggleOnLeft && showToggle && !inactiveChat && toggleElement}
      </div>

      {/* Center — session strip.
          flex-1 wrapper gives the strip a pre-allocated budget (~1/3 of the
          header) so packSessions reads an available-space value rather than
          its own current content width (chicken-and-egg fix). */}
      {/* Round 7 (Destin on round 6: "the alignment is all fucked up"): the whole name stack moves left,
          but the lights stay centred under the name (round 6 left them hanging past the dot), and the
          stack keeps a gap before the terminal switch instead of its arrow touching it. */}
      <div className={`flex-1 min-w-0 flex ${narrow ? 'justify-start pr-2' : 'justify-center'}`}>
      {/* Round 4 (Destin picked the lights bar: "prettier … clean up the dead space and improve
          alignment/centering"): the name, its arrow AND the lights are one stack with ONE hover
          background, so the lights read as part of the button. Only that bar gets the wrapper: the
          strip measures its PARENT's width to pack pills, and a `display: contents` wrapper has none
          (the desktop journeys found every pill but the active one gone). */}
      {narrow ? (
      // One button: ☰, then the name with the status lights under it, left-aligned with the name
      // (Destin on U-3: "they still stay under the name, to the right of the 3-line button. but they
      // align with the left side of name now"). The contains() check: the menu is a portal whose
      // clicks still bubble here through React, so its close button would reopen it otherwise.
      // WHY one real control in a filled box (Destin, 2026-12-09: "the top name/dot/3-line menu/button thing still doesn't
      // feel polished or like a proper button/ui element ... the top session menu button needs to feel interactive"):
      // at rest it was bare text with a hover tint a finger never sees, so on a phone nothing said "tap me" and nothing
      // answered a tap. It now sits in the same filled, rounded box as the files and terminal buttons at the right of
      // this bar (bg-inset rounded-md), dims and shrinks a touch while pressed (globals.css .phone-name-button), takes a
      // 44px tap height (coarse-hit), and is one focusable button for the keyboard and screen readers.
      <div role="button" tabIndex={0} aria-label="Open menu" aria-haspopup="menu"
        onClick={(e) => { if (e.currentTarget.contains(e.target as Node)) stripApi.current?.openList(); }}
        // WHY open on the finger's lift too (Destin, 2026-12-10, recorded on his phone: "i have to tap twice to open the
        // menu"): right after the menu was swiped closed, Android's browser delivered the next tap's touch and pointer
        // events but no click (it spends that tap stopping the swipe's leftover glide), so the first tap did nothing.
        // A touch that lifts where it landed opens the menu here; the click, when it does come, opens an open menu: no-op.
        onPointerDown={(e) => { nameTap.current = e.pointerType === 'mouse' ? null : { x: e.clientX, y: e.clientY }; }}
        onPointerUp={(e) => {
          const t = nameTap.current; nameTap.current = null;
          if (t && e.currentTarget.contains(e.target as Node) && Math.abs(e.clientX - t.x) < 10 && Math.abs(e.clientY - t.y) < 10) stripApi.current?.openList();
        }}
        onPointerCancel={() => { nameTap.current = null; }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); stripApi.current?.openList(); } }}
        className={`session-name-stack phone-name-button coarse-hit isolate relative cursor-pointer grid grid-cols-[auto_minmax(0,1fr)] items-center gap-y-px min-w-0 max-w-full pl-2.5 pr-3 py-1 rounded-md bg-inset ${FOCUS_RING}`}
        style={{ columnGap: PHONE_GLYPH_GAP }}>
      {/* Row 1: the ☰ and the name on one line, the ☰ standing on the letters' line (PHONE_LOOK). */}
      <span className="row-start-1 col-start-1 flex" style={{ transform: `translateY(${PHONE_LOOK.shift}px)` }}><ScreenMenuGlyph glyph={PHONE_LOOK.glyph} /></span>
      <span className="row-start-1 col-start-2 min-w-0 flex">{sessionStrip}</span>
      {/* Row 2: the lights under the name, starting at its first letter. ml-px: the current chat's ring pulls 1px
          left (-mx-px); this puts its edge on the name's first letter. */}
      <span className="row-start-2 col-start-2 h-2 ml-px flex items-center" style={{ marginTop: PHONE_DOTS_DROP }}><SessionLights ids={sessions.filter((s) => !isPastTabId(s.id)).map((s) => s.id) /* a past chat's tab is not an open session */} activeId={activeSessionId} statuses={sessionStatuses} ringActive /></span>
      </div>
      ) : sessionStrip}
      </div>

      {/* Right — view toggles. Symmetric reservation with the left cluster
          (see clusterStyle above) keeps the session strip window-centered. */}
      <div
        ref={rightClusterRef}
        className={`header-controls-right ${clusterFlexClass}flex items-center justify-end gap-1 sm:gap-2`}
        style={clusterStyle}
      >
        {/* Phone layout: Browser and Session files sit on the bar, beside the terminal switch
            (Destin on U-8: "browser can stay next to session files"). */}
        {narrow && <BrowserHeaderButton sessionId={activeSessionId} />}
        {narrow && <ArtifactDrawerButton activeSessionId={activeSessionId} projectRoot={sessions.find((s) => s.id === activeSessionId)?.cwd} hideCount />}
        {(narrow || !toggleOnLeft) && showToggle && !inactiveChat && toggleElement}
        {/* Files-drawer trigger — always visible; only the count badge is
            conditional (the original hide-at-zero plan was dropped — see the
            ArtifactDrawerButton docblock). Grouped with the game-panel toggle
            since both are panel toggles sharing identical pill styling. */}
        {/* Session files is a ||| menu row on narrow, so the button would
            be a duplicate entry point. */}
        {!narrow && (
          <ArtifactDrawerButton
            activeSessionId={activeSessionId}
            projectRoot={sessions.find((s) => s.id === activeSessionId)?.cwd}
          />
        )}
        {/* The Browser (2026-10-13): appears once this conversation has used the
            assistant's browser; the `|||` menu carries it on narrow screens. */}
        {!narrow && <BrowserHeaderButton sessionId={activeSessionId} />}
        {/* Not in the phone layout, where Games is a tile in the menu: a folding phone opened up is wider than 640px. */}
        {!narrow && <div className="bg-inset rounded-md p-0.5 hidden sm:block">
          {/* §4.1: the pane holds four games now, so the button names the pane,
              not the game. "Games" also matches the accessibility rule that a
              control's name says where it goes. */}
          <Tooltip text={challengePending ? 'Incoming challenge!' : 'Games'} placement="bottom">
          <button
            onClick={onToggleGamePanel}
            className={`px-2 py-1 rounded-[var(--radius-toggle)] transition-colors flex items-center gap-1 ${
              gamePanelOpen
                ? 'bg-accent text-on-accent'
                : challengePending && !gamePanelOpen
                  ? 'text-amber-700'
                  : ON_INSET_CONTROL
            }`}
            // Perf: steps(8) instead of ease-in-out — this pulses for as long
            // as a challenge is pending, and a smooth animation costs ~29% of
            // one core on a 180Hz panel (frame cost, not element cost). 8
            // opacity changes/sec reads identically on a 16px icon. See the
            // .animate-pulse comment in globals.css.
            style={challengePending && !gamePanelOpen ? {
              animation: 'challenge-pulse 2.5s steps(8) infinite',
            } : undefined}
          >
            <GamepadIcon className="w-4 h-4" />
          {gameConnected && (
            <span className={`w-1.5 h-1.5 rounded-full ${challengePending && !gamePanelOpen ? 'bg-amber-700' : 'bg-green-400'}`} />
          )}
          </button>
          </Tooltip>
        </div>}

        {/* Custom caption buttons (Windows/Linux only) */}
        {showCaptionButtons() && <CaptionButtons />}
      </div>
    </div>
  );
});

/** The welcome screen's header (P-6, Destin 2026-08-27: "a full frame around
 *  the welcome screen, as exists in terminal view, with settings/projects/
 *  minimize/maximize/close. no sessions switch ... no status bar chips or chat
 *  bar. just bare frame like terminal view").
 *
 *  A separate component rather than a `bare` prop on HeaderBar: HeaderBar's
 *  cluster-measurement hooks, session-strip reservation and view-toggle state
 *  are all session-scoped, and gating its JSX on a flag would still run every
 *  one of them for a bar with nothing to measure. This renders ONLY what works
 *  without a session — the Mac traffic-light pill, the shared gear, the Projects
 *  button (Project View is a full-screen overlay that needs no session) and the
 *  Windows/Linux caption buttons. No OverflowMenu on narrow viewports either:
 *  its rows are session-scoped (Session files, Connect 4), so the two app-level
 *  buttons render directly at every width.
 *
 *  Same `.header-bar` class + `WebkitAppRegion: drag` as HeaderBar, so the
 *  frameless window is still draggable from the welcome screen, globals.css's
 *  `.header-bar button { no-drag }` keeps the buttons clickable, the theme
 *  engine's header styles apply, and useChromeMeasurements (which queries
 *  `.header-bar` inside App's headerRef wrapper) publishes --top-chrome-height
 *  for the chrome-glass frame exactly as it does for a session. */
export function BareHeaderBar({ settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge }: {
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
}) {
  // WHY: the welcome screen has no session dots, but its controls share the wallpaper crop.
  const headerRef = useRef<HTMLDivElement>(null);
  useWallpaperHeaderInk(headerRef);
  return (
    // select-none: the header is chrome, not highlightable or copyable (Destin,
    // 2026-09-10). A session rename box inside stays editable: globals.css
    // re-enables text fields.
    <div ref={headerRef} className="header-bar flex items-center h-10 px-2 sm:px-3 shrink-0 select-none" style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}>
      <MacTrafficLights headerRef={headerRef} />
      <div className="header-controls-left flex items-center gap-1 sm:gap-2">
        <SettingsGearButton
          settingsOpen={settingsOpen}
          onToggleSettings={onToggleSettings}
          settingsBadge={settingsBadge}
          settingsDangerBadge={settingsDangerBadge}
        />
        <PagesButton />
        <ProjectsButton />
        <PinnedPageButtons />
      </div>
      {/* Empty middle — stays part of the drag region. */}
      <div className="flex-1 min-w-0" />
      <div className="header-controls-right flex items-center justify-end gap-1 sm:gap-2">
        {showCaptionButtons() && <CaptionButtons />}
      </div>
    </div>
  );
}
