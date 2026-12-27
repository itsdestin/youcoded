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
import { fingerSized } from '../device';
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

// Phone bar's ☰ + name button: they share one line, the ☰ sits on the letters' baseline in the
// name's colour, the dots go under the name. glyph: px; shift: px below the line's middle.
const PHONE_LOOK: { glyph: MenuGlyph; shift: number } = { glyph: { w: 11, h: 7.5, stroke: 1.5, tone: 'name' }, shift: 0.5 };
const PHONE_GLYPH_GAP = 7;
const PHONE_DOTS_DROP = -4;
import { ProjectsIcon } from './screen-icons';
import ErrorBoundary from './ErrorBoundary';

const isMac = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac');

/** Caption buttons for Windows and Linux: the window is frameless there, so without them it
 *  cannot be closed. */
// A function, not a constant: remote mode is only known once the phone's connection
// authenticates, long after this module loaded.
export const showCaptionButtons = () => typeof navigator !== 'undefined'
  && !isMac
  && getCapabilities().nativeWindows;

/** The toggle sits opposite the OS window buttons: left on Windows/Linux, right on macOS and
 *  Android (whose navigator.platform looks like Linux). */
const toggleOnLeft = typeof navigator !== 'undefined'
  && !navigator.platform.startsWith('Mac')
  && !isAndroid();

/** Also used by PageHost.tsx's own frame. */
export function CaptionButtons() {
  const claude = (window as any).claude;
  // Android also needs a render-time check: the workbench declares __PLATFORM__ after modules load.
  if (!claude?.window || isAndroid()) return null;

  const btnClass = `px-2 py-1 rounded-[var(--radius-toggle)] flex items-center justify-center ${ON_INSET_CONTROL}`;

  return (
    // `caption-buttons`: float chrome splits this pill into separate chips (float-chrome.css).
    <div className="caption-buttons flex bg-inset rounded-md p-0.5 gap-0.5">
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

/** macOS: a pill behind the native traffic lights, which Electron is told to centre inside it.
 *  Kept in sync by a ResizeObserver (header size) and a MutationObserver (chrome attributes,
 *  which can change radius without a size change). */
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

    const LIGHT_GROUP_W = 52;
    const LIGHT_GROUP_H = 14;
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
      // Floating chrome rounds the top-left corner, so nudge the lights past it.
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
    // Chrome-style changes can alter padding or radius without changing header size.
    const mo = new MutationObserver(update);
    mo.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-chrome-style', 'data-header-style'],
    });
    // Moving or fullscreening the window shifts the pill without a size change. rAF-coalesced:
    // window resize is not frame-batched (Wayland fires it per compositor configure).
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
      // pointer-events-none: clicks pass to the native lights painted on top.
      className="absolute bg-inset rounded-md pointer-events-none"
      style={{ display: 'none' }}
    />
  );
}

interface SessionEntry {
  id: string;
  name: string;
  cwd: string;
  /** SessionInfo.projectNotHere, shown as "(Not Available)" by the session menu. */
  projectNotHere?: string;
  permissionMode: string;
  /** Runtime backend — mirrors SessionInfo.provider. */
  provider?: SessionProvider;
  /** Native preset and model, mirrored from SessionInfo. */
  harnessId?: string;
  harnessName?: string;
  model?: string;
  /** Shell sessions only: the shell spawned ("Terminal · fish"). */
  shellName?: string;
}


interface Props {
  sessions: SessionEntry[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  // The trailing `preset?` must stay in this type: a shorter signature would compile and
  // silently stop forwarding it. Matches SessionStrip's prop.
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
  onOpenResumeBrowser: () => void;
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  defaultModel?: string;
  /** The saved default across every provider (Assistant settings). */
  defaultStartModel?: import('./model/ModelPicker').ModelChoice;
  defaultSkipPermissions?: boolean;
  defaultProjectFolder?: string;
  windowDirectory?: any;
  myWindowId?: number | null;
}

/** Opens ProjectView full screen. Needs an ArtifactProvider ancestor. `active` lights it in
 *  Project View's own band, where a second press returns to chat. */
export function ProjectsButton({ active = false }: { active?: boolean } = {}) {
  // Dispatch only: never redraws on artifact state changes.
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
      <ProjectsIcon />
    </button>
    </Tooltip>
  );
}

/** Files-drawer button. Always shown (the drawer must be reachable before any file exists);
 *  only the count badge is conditional. Needs ArtifactContext. */
function ArtifactDrawerButton({ activeSessionId, projectRoot, hideCount }: { activeSessionId: string | null; projectRoot?: string; hideCount?: boolean }) {
  const dispatch = useArtifactDispatch();
  // Open state is per session; a narrow selector so other sessions' file activity skips redraw.
  const drawerOpen = useArtifactSelector((s) => (activeSessionId ? (s.drawerOpenBySession[activeSessionId] ?? false) : false));
  const artifactCount = useArtifactCount(activeSessionId, projectRoot);

  return (
    <div className="bg-inset rounded-md p-0.5">
      {/* "Session": this one session's activity (viewed files too), not Project View's set. */}
      <Tooltip text="Session files" placement="bottom">
      <button
        type="button"
        onClick={() => {
          if (!activeSessionId) return;
          // Closing can discard a dirty editor draft: go through the Save/Discard/Cancel guard.
          guardDirtyEditor(() =>
            dispatch({ type: drawerOpen ? 'DRAWER_CLOSED' : 'DRAWER_OPENED', sessionId: activeSessionId }));
        }}
        className={`px-2 py-1 rounded-[var(--radius-toggle)] transition-colors flex items-center gap-1 ${
          drawerOpen ? 'bg-accent text-on-accent' : ON_INSET_CONTROL
        }`}
        // An explicit name: otherwise the accessible name is just the badge number.
        aria-label="Session files"
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
        {/* hideCount: the phone's top-right button shows no number. */}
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

/** One Settings gear for both the session header and the welcome header, so they cannot drift. */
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
      {/* The red data-loss dot wins over the remote badge. */}
      {settingsDangerBadge && !settingsOpen ? (
        <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-red-500" />
      ) : settingsBadge && !settingsOpen ? (
        <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-blue-500" />
      ) : null}
    </button>
    </Tooltip>
  );
}

// memo: unrelated shell state (a toast, a popup) must not re-render the bar and session strip.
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
  // One sampler covers late-mounting session dots through inherited CSS vars.
  useWallpaperHeaderInk(headerRef);
  const [showToggleLabels, setShowToggleLabels] = useState(true);

  // Phone layout (the layout rule, not bare width): the phone app at any size, and any window
  // under 640px. ☰ + chat name are one button opening the menu; Browser and Files sit top right.
  const narrow = usePhoneLayout();
  // In the phone layout the REMOTE label lives in the StatusBar pill row.
  const remoteInPills = narrow;
  const stripApi = useRef<{ openList: () => void; toggleList: () => void; openNewSession: () => void } | null>(null);
  const nameTap = useRef<{ x: number; y: number } | null>(null);
  const overflowProps = {
    activeSessionId,
    projectRoot: sessions.find((s) => s.id === activeSessionId)?.cwd,
    onToggleSettings, settingsBadge, settingsDangerBadge,
    onToggleGamePanel, gamePanelOpen, gameConnected, challengePending,
  };

  // Boundary: a session menu crash must not take down the whole app.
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

  // Only Claude Code has a terminal a person may look at (native and Antigravity have none, and a
  // shell session is nothing but a terminal), so only it gets the toggle.
  const activeSessionProvider = sessions.find(s => s.id === activeSessionId)?.provider;
  const showToggle = isClaudeCode(activeSessionProvider);
  // No terminal toggle on an unresumed chat: there is no terminal until it continues.
  const inactiveChat = isPastTabId(activeSessionId);

  // Toggle labels are the first thing to drop when the header is tight.
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const compute = () => {
      // Below ~560px the labels cost the session strip too much room.
      const w = el.clientWidth;
      setShowToggleLabels(w >= 560);
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Both side clusters reserve the same width (widest natural width * headroom) so the session
  // strip stays window-centred. Measure the shrink-0 CHILDREN, not the container: our applied
  // width would otherwise feed back into the next measurement.
  const leftClusterRef = useRef<HTMLDivElement>(null);
  const rightClusterRef = useRef<HTMLDivElement>(null);
  const [reservedWidth, setReservedWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    const header = headerRef.current;
    const left = leftClusterRef.current;
    const right = rightClusterRef.current;
    if (!header || !left || !right) return;

    const CLUSTER_HEADROOM = 1.2;
    const MIN_STRIP_WIDTH = 180;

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
      // Ease the headroom toward 1.0 if the strip would get too narrow, but never reserve less than
      // the content, or the strip paints over the gear.
      const cap = Math.max(maxNat, (headerW - MIN_STRIP_WIDTH) / 2);
      const reserved = Math.min(ideal, cap);
      const next = Math.ceil(reserved);
      // 2px dedup: otherwise sub-pixel jitter fires many updates during the label animation.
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

  // Before measurement both clusters fall back to flex-1. The phone bar skips the equal
  // reservation: its name starts at the left and fills what the two sides leave.
  const ownWidths = narrow;
  const clusterStyle: React.CSSProperties | undefined = ownWidths ? undefined : reservedWidth != null
    ? { flex: '0 0 auto', width: `${reservedWidth}px`, transition: 'width 200ms ease' }
    : undefined;
  const clusterFlexClass = ownWidths ? 'shrink-0 ' : reservedWidth == null ? 'flex-1 ' : '';

  // Narrow swaps the two-segment pill for one icon button. The wide toggle owns its measured
  // geometry, so crossing the breakpoint unmounts it rather than leaving stale measurements.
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
    // select-none: header chrome is not selectable (globals.css re-enables text fields).
    <div ref={headerRef} className="header-bar flex items-center h-10 px-2 sm:px-3 shrink-0 select-none" style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}>
      <MacTrafficLights headerRef={headerRef} />
      {/* No min-w-0: left children are shrink-0; collapsing would let SessionStrip paint over
          the gear. */}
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
        {/* Wide layouts only; narrow reaches Pages and Projects through the ☰ menu. */}
        {!narrow && <PagesButton />}
        {!narrow && <ProjectsButton />}
        {!narrow && <PinnedPageButtons />}
        {isRemoteMode() && !remoteInPills && (
          <Tooltip text="Connected to another computer">
            <span className="text-3xs font-medium px-1.5 py-0.5 rounded-sm bg-blue-500/15 text-fg-2 border border-blue-500/40 shrink-0">
              REMOTE
            </span>
          </Tooltip>
        )}
        {/* Narrow puts the toggle on the right on every platform. */}
        {!narrow && toggleOnLeft && showToggle && !inactiveChat && toggleElement}
      </div>

      {/* The flex-1 wrapper gives the strip a fixed budget, so packSessions reads available
          space rather than its own content width. */}
      <div className={`flex-1 min-w-0 flex ${narrow ? 'justify-start pr-2' : 'justify-center'}`}>
      {/* Only the lights bar gets the name-stack wrapper: the strip measures its PARENT to pack
          pills, and a `display: contents` wrapper has no width. */}
      {narrow ? (
      // One button: ☰, name, status lights. The contains() check: the menu is a portal whose clicks
      // bubble here through React, so its close button would reopen it.
      <div role="button" tabIndex={0} aria-label="Open menu" aria-haspopup="menu"
        onClick={(e) => { if (e.currentTarget.contains(e.target as Node)) stripApi.current?.openList(); }}
        // Open on finger lift too: after a swipe-close Android can deliver the next tap without a click.
        onPointerDown={(e) => { nameTap.current = e.pointerType === 'mouse' ? null : { x: e.clientX, y: e.clientY }; }}
        onPointerUp={(e) => {
          const t = nameTap.current; nameTap.current = null;
          if (t && e.currentTarget.contains(e.target as Node) && Math.abs(e.clientX - t.x) < 10 && Math.abs(e.clientY - t.y) < 10) stripApi.current?.openList();
        }}
        onPointerCancel={() => { nameTap.current = null; }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); stripApi.current?.openList(); } }}
        className={`session-name-stack phone-name-button coarse-hit isolate relative cursor-pointer grid grid-cols-[auto_minmax(0,1fr)] items-center gap-y-px min-w-0 max-w-full pl-2.5 pr-3 py-1 rounded-md bg-inset ${FOCUS_RING}`}
        style={{ columnGap: PHONE_GLYPH_GAP }}>
      <span className="row-start-1 col-start-1 flex" style={{ transform: `translateY(${PHONE_LOOK.shift}px)` }}><ScreenMenuGlyph glyph={PHONE_LOOK.glyph} /></span>
      <span className="row-start-1 col-start-2 min-w-0 flex">{sessionStrip}</span>
      {/* ml-px offsets the current chat ring's 1px pull left. */}
      <span className="row-start-2 col-start-2 h-2 ml-px flex items-center" style={{ marginTop: PHONE_DOTS_DROP }}><SessionLights ids={sessions.filter((s) => !isPastTabId(s.id)).map((s) => s.id) /* a past chat's tab is not an open session */} activeId={activeSessionId} statuses={sessionStatuses} ringActive /></span>
      </div>
      ) : sessionStrip}
      </div>

      {/* Symmetric with the left cluster (see clusterStyle). */}
      <div
        ref={rightClusterRef}
        className={`header-controls-right ${clusterFlexClass}flex items-center justify-end gap-1 sm:gap-2`}
        style={clusterStyle}
      >
        {narrow && <BrowserHeaderButton sessionId={activeSessionId} />}
        {narrow && <ArtifactDrawerButton activeSessionId={activeSessionId} projectRoot={sessions.find((s) => s.id === activeSessionId)?.cwd} hideCount />}
        {(narrow || !toggleOnLeft) && showToggle && !inactiveChat && toggleElement}
        {!narrow && (
          <ArtifactDrawerButton
            activeSessionId={activeSessionId}
            projectRoot={sessions.find((s) => s.id === activeSessionId)?.cwd}
          />
        )}
        {/* The Browser button appears once the conversation has used it. */}
        {!narrow && <BrowserHeaderButton sessionId={activeSessionId} />}
        {/* Not in the phone layout (Games is a menu tile): an unfolded phone is wider than 640px. */}
        {!narrow && <div className="bg-inset rounded-md p-0.5 hidden sm:block">
          <Tooltip text={challengePending ? 'Incoming challenge!' : 'Games'} placement="bottom">
          <button
            onClick={onToggleGamePanel}
            className={`px-2 py-1 rounded-[var(--radius-toggle)] transition-colors flex items-center gap-1 ${
              gamePanelOpen
                ? 'bg-accent text-on-accent'
                : challengePending && !gamePanelOpen
                  ? 'text-warning-fg'
                  : ON_INSET_CONTROL
            }`}
            // steps(8): a smooth infinite animation costs real CPU on high-refresh panels (see
            // .animate-pulse in globals.css).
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

        {showCaptionButtons() && <CaptionButtons />}
      </div>
    </div>
  );
});

/** The welcome screen's bare header: traffic-light pill, gear, Projects and caption buttons,
 *  only what works without a session. Separate from HeaderBar so none of its session-scoped
 *  measuring runs. Keeps `.header-bar` (drag region, theme styles, --top-chrome-height). */
export function BareHeaderBar({ settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge }: {
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
}) {
  // Controls here share the wallpaper crop too.
  const headerRef = useRef<HTMLDivElement>(null);
  useWallpaperHeaderInk(headerRef);
  return (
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
      {/* Empty middle stays draggable. */}
      <div className="flex-1 min-w-0" />
      <div className="header-controls-right flex items-center justify-end gap-1 sm:gap-2">
        {showCaptionButtons() && <CaptionButtons />}
      </div>
    </div>
  );
}
