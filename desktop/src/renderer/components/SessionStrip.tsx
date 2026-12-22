import React, { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import WallpaperBackdrop from './WallpaperBackdrop';
import { createPortal } from 'react-dom';
import { markPointerSwitch } from '../hooks/use-focus-composer-after-switch';
import { noteSwitchIntent, type SwitchCause } from '../state/switch-marks';
import { SessionStatusColor } from './StatusDot';
import { Tooltip } from './ui';
import { ScreenMenuTop, registerPhoneMenuOpener, setPhoneMenuOpen } from './header/phone-screen-menu';
import { phoneMenuStyle, usePhoneMenuLeaving, usePhoneMenuEntry, usePhoneMenuOpenSwipe, usePhoneMenuSwipe } from './header/phone-session-menu';
import { usePhoneLayout } from '../hooks/use-phone-layout';
import { usePastChatContinued } from '../state/past-chat-reader';
import { getCapabilities, isAndroid } from '../platform';
import { NO_FOLDER_CWD } from '../../shared/no-folder';
import { inPhoneApp } from '../device';
import { defaultRuntime, type Runtime } from './RuntimeBinding';
import { type ModelChoice } from './model/ModelPicker';
import { type PackResult } from './header/pack-sessions';
import { pillLabelStyle } from './header/pill-label-style';
import { pillSurfaceClass } from './header/control-states';
import { useEscClose, useEscCovered } from '../hooks/use-esc-close';
import { isTypingTarget } from '../utils/is-typing-target';
import { useTagRegistry } from '../hooks/useTagRegistry';
import { ContextMenu } from './context-menu/ContextMenu';
import SessionRenameDialog from './SessionRenameDialog';
import { useRenamedSessions } from './assistant-settings/use-renamed-sessions';
import { useNewSessionForm } from './NewSessionForm';
import { gateAgyNotice, type StartAnswer } from '../state/agy-notice';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { PhoneSessionDetails, type PhoneCardActions } from './header/phone-session-card';
import { SessionDot, GLOW_SHADOW, type SessionEntry, type WindowDirectory } from './header/session-marks';
import { usePillDrag } from './header/use-pill-drag';
import { usePillMenu } from './header/use-pill-menu';
import { usePillMetrics, usePackedRow } from './header/use-pill-packing';
import { SessionMenuLists } from './header/SessionMenuLists';
import { SessionMenuFooter } from './header/SessionMenuFooter';

interface Props {
  sessions: SessionEntry[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onCreateSession: (cwd: string, dangerous: boolean, model: string, provider?: Runtime, launchInNewWindow?: boolean, binding?: { providerId: string; modelId: string }, preset?: string) => void | Promise<StartAnswer>;
  // WHY (2026-09-07): name is optional so the confirm prompt can show a real
  // session name for a "sessions in other windows" row — that session isn't
  // in the `sessions` array App.tsx uses to look names up by id.
  onCloseSession: (id: string, name?: string) => void;
  sessionStatuses?: Map<string, SessionStatusColor>;
  // WHY: `onResumeSession` is no longer accepted here. The strip never invoked
  // it — resuming is owned by the ResumeBrowser modal, opened via
  // `onOpenResumeBrowser` below. App/HeaderBar were still passing it through;
  // those call sites are updated in the same commit.
  onOpenResumeBrowser: () => void;
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  defaultModel?: string;
  /** The saved default across EVERY provider (Assistant settings → Default
   *  model). `defaultModel` beside it is the Claude alias this form has always
   *  had; on its own it could not express "my default is GPT-5.6", which is why
   *  a non-Claude default was written down and then ignored (contract R5). */
  defaultStartModel?: ModelChoice;
  defaultSkipPermissions?: boolean;
  defaultProjectFolder?: string;
  /** Window directory (for switcher's "Sessions in other windows" group). */
  windowDirectory?: WindowDirectory | null;
  /** This renderer's own window id — excluded from remote sessions group. */
  myWindowId?: number | null;
  /** The buddy's chat window (buddy rebuild, 2026-10-25): it SHOWS any window's sessions and owns none. So nothing here
   *  can be dragged — a reorder would reorder another window's strip, and a tear-off would pull a session out of the
   *  window that owns it into a new one — the move-to-window menu is off, and the list is titled "All sessions". */
  viewer?: boolean;
  /** Phone layout round (header/phone-session-menu.tsx): the header's ☰ / + open this list. */
  menuApiRef?: React.MutableRefObject<{ openList: () => void; toggleList: () => void; openNewSession: () => void } | null>;
  /** The ☰ menu's places, drawn under the list when it is the side drawer. */
  drawerFooter?: React.ReactNode;
}

/* ── Adaptive session name — shrinks font / adds lines to fit ── */

// P-8 (2026-08-28): one line, cut with an ellipsis, full name on hover.
// This used to wrap to three lines and shrink to 11px to fit the whole name,
// which made six of ten rows two or three lines tall (70px against 42px) and
// left the menu's rows visibly uneven. The project folder now sits on its own
// second line under the name, so the name gets the row's full width.
/* ── Main component ──────────────────────────────────────── */

export default function SessionStrip({
  sessions: sourceSessions, activeSessionId, onSelectSession: selectSession,
  onCreateSession, onCloseSession, sessionStatuses,
  onOpenResumeBrowser, onReorderSessions,
  defaultModel, defaultStartModel, defaultSkipPermissions, defaultProjectFolder,
  windowDirectory, myWindowId, viewer, menuApiRef, drawerFooter,
}: Props) {
  // SWITCH MARKS (2026-10-05): every user-driven switch from this strip says WHY and WHEN before it selects, so the hitch recorder
  // can start its clock at the input event itself (state/switch-marks.ts). A press on the already-active session is not a switch
  // and notes nothing (otherwise its stale timestamp would be blamed for the next, unrelated switch). A ref keeps this callback's
  // identity stable across switches.
  const activeIdRef = useRef(activeSessionId);
  activeIdRef.current = activeSessionId;
  const onSelectSession = useCallback((id: string, cause: SwitchCause = 'pill', ev?: { timeStamp?: number; type?: string; detail?: number }) => {
    if (id !== activeIdRef.current) noteSwitchIntent(cause, ev);
    // Composer focus (hooks/use-focus-composer-after-switch.ts): only a pointer made switch. No event = a drop; a pointerdown =
    // a pill press; detail > 0 = a real click. Enter/Space (detail 0 or a keydown) and the Shift-hold switcher ('key') do not.
    if (id !== activeIdRef.current && cause !== 'key' && (!ev || ev.type === 'pointerdown' || (ev.detail ?? 0) > 0)) markPointerSwitch();
    selectSession(id);
  }, [selectSession]);
  const sourceNames = useMemo(() => Object.fromEntries(sourceSessions.map((s) => [s.id, s.name])), [sourceSessions]);
  const previewNames = useRenamedSessions(sourceNames);
  const sessions = useMemo(() => sourceSessions.map((s) => previewNames[s.id] === undefined
    ? s : { ...s, name: previewNames[s.id] }), [sourceSessions, previewNames]);
  // One registry read for the whole menu: the rows need tag COLOURS, and a hook
  // per row would be one tags.list() per row.
  const tagsById = useTagRegistry().byId;

  // Artifact dispatch — SessionStrip renders only in the main window, inside
  // the ArtifactContext provider, so calling the hook at top level is safe.
  // Used by the FolderSwitcher "Manage projects…" footer to open Project View.
  const [menuOpen, setMenuOpen] = useState(false);
  // WHY (phone layout, built 2026-12-06): in the phone layout this list IS the full-screen menu that the
  // ☰ + name button opens (header/phone-screen-menu.tsx); everywhere else it is today's dropdown.
  const phone = usePhoneLayout();
  // The phone menu stays drawn while it slides out (header/phone-session-menu.tsx).
  const menuLeaving = usePhoneMenuLeaving(menuOpen, phone);
  const [menuEntry, settleMenuEntry] = usePhoneMenuEntry(menuOpen);
  // A past chat continued from the reader closes the menu that was waiting under it.
  const continuedCount = usePastChatContinued();
  useEffect(() => { if (continuedCount) setMenuOpen(false); }, [continuedCount]);
  const [shiftNavIdx, setShiftNavIdx] = useState<number>(-1);
  const shiftNavActive = useRef(false);
  // Photo-only build: `shoot` opens the list, or the Shift-hold switcher (the same list, Shift-navigation armed).
  useScreenOpen('chat/sessions', () => setMenuOpen(true));
  useScreenOpen('chat/switcher', () => { shiftNavActive.current = true; const i = sessions.findIndex((s) => s.id === activeSessionId); setShiftNavIdx(i >= 0 ? i : 0); setMenuOpen(true); });
  useScreenOpen('chat/rename-session', () => setRenameId(activeSessionId));
  const [showNewForm, setShowNewForm] = useState(false);
  // The popover at z-9000 sits above a first-time warning, and its outside-click closer reads a click in the dialog as
  // "outside", so the popover hides while one is up. Only `menuOpen` flips: the form keeps every field.
  const form = useNewSessionForm({ active: showNewForm, warning: { onShow: () => setMenuOpen(false), onSettle: () => setMenuOpen(true) } });
  const { load, create, willSkip } = form;
  // The New session button's body, shared with the phone header's + button.
  const openNewForm = useCallback(() => {
    // WHY "No folder" on a phone (iPhone sweep F-7): the phone's first session opens on "No folder" (App.tsx openWelcomeForm); this form
    // opened on "Select folder…", an unexplained empty choice with Create still enabled.
    load({ cwd: defaultProjectFolder || (inPhoneApp() ? NO_FOLDER_CWD : ''), skipPermissions: defaultSkipPermissions, model: defaultModel, startModel: defaultStartModel });
    // usePreset re-arms the heuristic itself on the showNewForm
    // false→true edge — no manual touched reset needed here.
    setShowNewForm(true);
  }, [defaultProjectFolder, defaultSkipPermissions, defaultModel, defaultStartModel, load]);
  useEffect(() => registerPhoneMenuOpener(() => setMenuOpen(true)), []);
  useEffect(() => { setPhoneMenuOpen(phone && menuOpen); return () => setPhoneMenuOpen(false); }, [phone, menuOpen]);
  if (menuApiRef) menuApiRef.current = { openList: () => setMenuOpen(true), toggleList: () => handleMenuToggle(), openNewSession: () => { openNewForm(); setMenuOpen(true); } };
  // Launch the new session in its own peer window instead of this one.
  // Hidden on platforms without multi-window support (Android / remote-shim).
  const [launchInNewWindow, setLaunchInNewWindow] = useState(false);
  // WHY nativeWindows too (2026-11-01 phone test): the remote shim defines openDetached as a no-op, so a phone offered "Launch in new window".
  const detachAvailable = getCapabilities().nativeWindows && typeof (window as any).claude?.detach?.openDetached === 'function';
  const menuRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const pillBarRef = useRef<HTMLDivElement>(null);

  // Home path is now auto-selected by FolderSwitcher on mount

  // Close menu on outside click (check both trigger area and portal dropdown)
  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e: MouseEvent) => {
      // WHY (Destin, 2026-12-09: "x on session details should go back to the sessions menu. currently closes it fully"):
      // a popup opened from the menu (Session details, Rename, the close question) is portaled outside the menu's box,
      // so a tap on its ✕ or its backdrop counted as "outside" and closed the menu under it. While a popup is on top
      // of the menu, a tap belongs to that popup; closing it leaves the menu as it was.
      // Phone only: the desktop dropdown's own pickers keep their old outside-click behaviour.
      if (phoneRef.current && !menuIsTop()) return;
      const target = e.target as Node;
      // Lights bar (round 4): the whole name stack is the list's button, so a press anywhere on it is not "outside".
      const inTrigger = menuRef.current?.contains(target) || (target instanceof Element && !!target.closest('.session-name-stack'));
      const inDropdown = dropdownRef.current?.contains(target);
      // Fix: the FolderSwitcher's dropdown is PORTALED to document.body (to
      // escape this menu's overflow-hidden), so the contains() checks above
      // can't see it. Without this check, a mousedown on the portaled panel
      // counted as "outside", closed the menu, and unmounted the picker BEFORE
      // its click could fire — "Manage projects…" and row selection did nothing.
      const inFolderPortal = target instanceof Element && !!target.closest('[data-folder-switcher-portal]');
      // Same trap for the Provider/Model Select menus (RuntimeBinding): those
      // portal to document.body too (data-select-portal), so a click on an
      // option would otherwise close this menu and unmount the Select before
      // its onChange fires — the exact bug above, one component over.
      const inSelectPortal = target instanceof Element && !!target.closest('[data-select-portal]');
      // Third instance of the same trap: the unified <ModelPicker> portals its
      // dropdown to document.body as well. Without this, clicking a model (or
      // its favourite star, or a filter chip) closed this menu and unmounted
      // the picker before the click landed.
      const inModelPortal = target instanceof Element && !!target.closest('[data-model-picker-portal]');
      if (!inTrigger && !inDropdown && !inFolderPortal && !inSelectPortal && !inModelPortal) {
        setMenuOpen(false);
        setShowNewForm(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menuOpen]);

  // Shift-hold session switcher: hold Shift to open dropdown, arrow keys to
  // navigate, release Shift to switch to the highlighted session
  const shiftHoldTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(document.activeElement)) return;

      // Bare Shift press — start hold timer to open dropdown
      if (e.key === 'Shift' && !e.ctrlKey && !e.altKey && !e.metaKey && !shiftNavActive.current) {
        shiftHoldTimer.current = setTimeout(() => {
          shiftHoldTimer.current = null;
          shiftNavActive.current = true;
          const currentIdx = sessions.findIndex(s => s.id === activeSessionId);
          setShiftNavIdx(currentIdx >= 0 ? currentIdx : 0);
          setMenuOpen(true);
        }, 350);
        return;
      }

      // Arrow keys while shift-nav is active
      if (shiftNavActive.current && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        setShiftNavIdx(prev => {
          if (e.key === 'ArrowDown') return Math.min(prev + 1, sessions.length - 1);
          return Math.max(prev - 1, 0);
        });
        return;
      }

      // Any other key while Shift is held — cancel switcher (timer or already open)
      if (shiftHoldTimer.current) {
        clearTimeout(shiftHoldTimer.current);
        shiftHoldTimer.current = null;
      }
      if (shiftNavActive.current) {
        shiftNavActive.current = false;
        setShiftNavIdx(-1);
        setMenuOpen(false);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') {
        // Cancel hold timer if Shift was released before it fired
        if (shiftHoldTimer.current) {
          clearTimeout(shiftHoldTimer.current);
          shiftHoldTimer.current = null;
        }
        if (shiftNavActive.current) {
          // Release Shift — select the highlighted session and close
          shiftNavActive.current = false;
          setShiftNavIdx(idx => {
            if (idx >= 0 && idx < sessions.length) {
              onSelectSession(sessions[idx].id, 'key', e);
            }
            return -1;
          });
          setMenuOpen(false);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      if (shiftHoldTimer.current) clearTimeout(shiftHoldTimer.current);
    };
  }, [sessions, activeSessionId, onSelectSession]);

  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  // The pack on screen, for the drag's event handlers (set by usePackedRow).
  const packRef = useRef<PackResult>({ expanded: new Set(), collapsed: sessions.map(s => s.id), overflow: [], pillBudget: 0 });
  const { hasPills, metrics, measurementsOf, font, themeApplied } = usePillMetrics(sessions, pillBarRef);
  const { twinMount, frozenPackRef, suppressClick, grabOffsetInPill, hoverLock, handleEnter, handleLeave, tearOffModel, handlePointerDown, handlePointerMove, handlePointerUp, carriedEl, carriedPos, handleDragStart, handleDragEnd, handleDragOver, handleDrop, handleClick, pillElement, flow, dragOffsets, veiledRef, hoveredId, dragActive, postDropHold, setPostDropHold, dragId, dragLeft, settle, setSettle, reorderQuiet, incomingDropActive, carried, dragging, dotIdsRef } = usePillDrag({
    sessions, activeSessionId, sessionStatuses, onSelectSession, onReorderSessions, viewer, phoneRef, pillBarRef, packRef, metrics, measurementsOf,
  });
  const { handlePillContextMenu, pillMenuEntries, renameId, setRenameId, pillMenu, setPillMenu } = usePillMenu({ sessions, windowDirectory, myWindowId, viewer });
  const { expandArmed, displayPack, peekRoom, pack } = usePackedRow({
    sessions, activeSessionId, metrics, measurementsOf, pillBarRef, packRef, frozenPackRef, dragId, dragLeft, postDropHold,
  });
  dotIdsRef.current = new Set(displayPack.collapsed); // which pills are dots, for the drag's frame loop

  const handleMenuToggle = useCallback(() => {
    setMenuOpen(prev => !prev);
    setShowNewForm(false);
  }, []);
  // WHY: Escape left the All Sessions menu open — only the arrow closed it (UX tester, 2026-09-26).
  // WHY the phone peels the form first (Destin, 2026-12-07: "back gestures dont go back properly"):
  // on the full-screen menu the form is a step inside it, so Back returns to the list. The desktop
  // dropdown keeps one Escape closing everything, as before.
  const showNewFormRef = useRef(showNewForm);
  showNewFormRef.current = showNewForm;
  const menuIsTop = useEscClose(menuOpen, useCallback(() => {
    if (phoneRef.current && showNewFormRef.current) { setShowNewForm(false); return; }
    setMenuOpen(false); setShowNewForm(false);
  }, []));
  // A popup opened from the phone menu (Session details, the close question) draws over it (phoneMenuStyle).
  const menuCovered = useEscCovered(menuOpen && phone, menuIsTop);
  // The phone cards' buttons (header/phone-session-card.tsx). One stable object whose handlers read the
  // latest props through a ref, so the memoised cards never redraw for a new closure (renderer-lists).
  const [phoneDetails, setPhoneDetails] = useState<{ id: string; name: string } | null>(null);
  const cardLatest = useRef({ sessions, onSelectSession, onCloseSession });
  cardLatest.current = { sessions, onSelectSession, onCloseSession };
  const nameOf = (id: string) => cardLatest.current.sessions.find((x) => x.id === id)?.name ?? 'Untitled session';
  const activeCardActions = useMemo<PhoneCardActions>(() => ({
    open: (id) => { (cardLatest.current.onSelectSession as (id: string, src?: string) => void)(id, 'menu'); setMenuOpen(false); },
    // WHY the menu stays open under these (Destin, 2026-12-09: Session details "and closing it is bugged out ...
    // flickery/jittery"): the menu used to close for the popup and be rebuilt when it closed. It now steps below the
    // popup while it is up (menuCovered → phoneMenuStyle) and is simply there again afterwards, scroll and search kept.
    details: (id) => setPhoneDetails({ id, name: nameOf(id) }),
    // Closing several chats in a row stays in the menu (outside UX tester U5, 2026-12-07).
    close: (id) => cardLatest.current.onCloseSession(id, nameOf(id)),
  }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const pastCardDetails = useCallback((id: string, name: string) => setPhoneDetails({ id, name }), []);
  // Stable, so the phone menu's head does not re-run its open/close effect on every render.
  const closeMenuList = useCallback(() => setMenuOpen(false), []);
  const reopenMenuList = useCallback(() => setMenuOpen(true), []);
  const menuSwipe = usePhoneMenuSwipe(phone && menuOpen, closeMenuList);
  // Swipe right in the chat to pull the menu open (phone-session-menu.tsx).
  usePhoneMenuOpenSwipe(phone, menuOpen, reopenMenuList, closeMenuList, dropdownRef, settleMenuEntry);

  const handleCreate = () => create((pick) => {
    const started = onCreateSession(
      form.cwd,
      pick.skipPermissions,
      pick.model ?? '', // '' = agy's own default model (the create drops an empty model)
      form.runtime,
      launchInNewWindow,
      pick.binding,
      pick.preset,
    );
    setMenuOpen(false);
    setShowNewForm(false);
    form.setDangerous(defaultSkipPermissions || false);
    form.setModel(defaultModel || 'sonnet');
    setLaunchInNewWindow(false);
    // The remembered default, not the literal 'claude': a ChatGPT-only install's default would otherwise last one chat.
    form.setRuntime(defaultRuntime());
    if (defaultStartModel) form.applyModelChoice(defaultStartModel);
    // WHY not openNewForm: it starts the form afresh, and Cancel on the Antigravity notice must bring back what was filled in.
    if (form.runtime === 'antigravity') {
      void Promise.resolve(started).then((answer) => {
        if (answer !== 'declined') return;
        form.setCwd(form.cwd); form.setDangerous(form.dangerous); form.setModel(form.model); setLaunchInNewWindow(launchInNewWindow);
        form.applyModelChoice({ runtime: 'antigravity', modelId: form.agyModel });
        setShowNewForm(true); setMenuOpen(true);
      });
    }
  }, (go) => gateAgyNotice(go, { onShow: () => setMenuOpen(false), onSettle: () => setMenuOpen(true) }));

  // Android always forces single-session mode (no room for siblings on mobile chrome).
  // The phone layout's bar shows ONLY the current session's name, as Android already does.
  const forceSingle = isAndroid() || phone;
  const hiddenCount = sessions.length - (forceSingle ? Math.min(1, sessions.length) : 0);
  const visibleSessions = forceSingle
    ? sessions.filter(s => s.id === activeSessionId)
    : sessions.filter(s => displayPack.expanded.has(s.id) || displayPack.collapsed.includes(s.id));

  // After the hooks above: an early return before them would change the hook
  // order between renders.
  if (sessions.length === 0) return null;

  return (
    <>
      <div
        ref={pillBarRef}
        data-session-strip
        data-menu-open={menuOpen || undefined /* round 4: the lights under the name fade while the list is open (CSS :has) */}
        // Pointer capture is set on this container during drag (see handlePointerDown).
        // React's event delegation still fires the pill's onPointerMove/onPointerUp
        // because events bubble up through the captured element, but we also listen
        // here as a safety net in case the pill unmounts mid-drag (live tear-off).
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onMouseLeave={() => { setPostDropHold(false); hoverLock.current = null; }}
        // 'html-drag' only — reorder of our own pill and adoption of another
        // window's; inert on every other model, where no browser drag exists.
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className={`session-strip relative flex items-center gap-0.5 ${phone ? 'cursor-pointer' : 'bg-inset'} rounded-full ${phone ? '' : 'px-1.5 py-0.5'} overflow-hidden min-w-0 shrink transition-shadow ${incomingDropActive ? 'ring-2 ring-accent/70' : ''}`}
      >
        {/* ── Session pills ──────────────────────────────── */}
        {/* WHY plain text on the phone (Destin, 2026-12-07: "the session name in the top still slides
            around"): the desktop pill animates its width and position as sessions switch and the row
            repacks. The phone shows only the current name, so it is a still title that truncates. */}
        {phone ? (
          <span className="session-phone-title block min-w-0 truncate text-sm font-medium text-fg-2 select-none">
            {sessions.find((x) => x.id === activeSessionId)?.name ?? ''}
          </span>
        ) : visibleSessions.map((s, idx) => {
          const color = sessionStatuses?.get(s.id) || 'gray';
          const isActive = s.id === activeSessionId;
          const isHovered = hoveredId === s.id;
          const isBeingDragged = dragId === s.id && dragActive;   // see dragActive
          const showName = forceSingle
            ? isActive
            : displayPack.expanded.has(s.id) || isHovered || isActive;
          // A HOVER PEEK: the name is showing only because the cursor is on it.
          // The packer reserved no room for this pill, so the name is capped
          // (pill-label-style.ts).
          const hoverPeek = !isActive && !displayPack.expanded.has(s.id);
          const isDot = !displayPack.expanded.has(s.id);

          // WHY pr-0 (2026-09-27): a dot ends in the 6px gap, a name in its 7px tail —
          // each matching the left side. px-1.5 left the right visibly wider.
          const pillClass = `
                  relative flex items-center gap-1.5 rounded-full pl-1.5 pr-0 py-px
                  border select-none touch-none overflow-hidden
                  ${phone /* a plain title, one hover area with ☰ */ ? 'border-transparent' : pillSurfaceClass(showName && (isActive || !displayPack.expanded.has(s.id)), dragging)}`;
          const pillBody = (
            <>
                {!phone /* phone layout (D-1): this dot moves into the lights, ringed */ && <SessionDot color={color} isActive={isActive} />}
                <span
                  className={`session-pill__label text-xs font-medium text-fg-2 ${isActive ? 'min-w-0' : ''}`}
                  style={pillLabelStyle({
                    showName,
                    isActive,
                    packExpanded: displayPack.expanded.has(s.id),
                    // The repack-churn kill-switch is lifted for every pill
                    // during the switch window: the new active pill opens and
                    // the old one closes in the same motion.
                    animateExpand: expandArmed,
                    nameWidth: metrics.get(s.id)?.nameWidth ?? 0,
                    room: peekRoom,
                  })}
                >
                  {/* Laid out once at full width; the box above clips and fades
                      it. See .session-pill__name in globals.css. */}
                  <span className="session-pill__name">{s.name}</span>
                </span>
            </>
          );

          return (
            <React.Fragment key={s.id}>
              <Tooltip text={s.name}>
              <button
                data-session-idx={idx}
                data-session-id={s.id}
                onPointerDown={(e) => handlePointerDown(e, s.id, true)}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                // A plain-title bar's name IS the list button (round 3); the arrow beside it does the same.
                onClick={(e) => (phone ? undefined /* the ☰ + name button owns the click */ : handleClick(s.id, e))}
                onContextMenu={(e) => handlePillContextMenu(e, s.id)}
                // 'html-drag' only (Linux/Wayland): the browser starts a native
                // drag from the press. Everywhere else the pointer path owns
                // the whole gesture and a draggable pill would break it.
                draggable={tearOffModel === 'html-drag' && !viewer}
                onDragStart={(e) => handleDragStart(e, s.id)}
                onDragEnd={handleDragEnd}
                // Fix: these used to be `undefined` for pack-expanded pills.
                // A pill the packer collapsed to a dot while the cursor was
                // already on it therefore never received a mouseenter and sat
                // as a dot until the user moved away and back. Always attach;
                // decide inside, where pack state is read at event time.
                onMouseEnter={() => handleEnter(s.id)}
                onMouseLeave={handleLeave}
                className={`${pillClass} ${isActive ? 'min-w-0 shrink' : 'shrink-0'} ${isBeingDragged ? 'cursor-grabbing' : ''}${veiledRef.current.has(s.id) ? ' session-pill--veiled' : ''}`}
                style={{
                  // Explicit property list, not `all`: `all` animates every
                  // animatable property that changes, including layout ones, and
                  // each animating property is presented at the panel's full
                  // refresh rate. Only these change on hover/active/drag.
                  // box-shadow is in the list because the active pill's glow is
                  // set right below from GLOW_SHADOW — without it the glow would
                  // snap on.
                  // The in-flow box of the pill in hand keeps its slot but is
                  // not drawn — its twin below is. Its label still animates
                  // (so the row reshapes on a select-on-press), hence the
                  // ordinary transition list, not 'none'.
                  visibility: isBeingDragged ? 'hidden' : undefined,
                  transition: (reorderQuiet || settle?.deltas.has(s.id) && settle.phase === 'hold')
                      // The render in which the DOM order changes, and the
                      // 'hold' render of the settle: nothing may animate, see
                      // the layout effect above.
                      ? 'none'
                      // `transform` gets the settle curve when a drop is gliding
                      // home. During a drag a DOT stepping aside does not animate
                      // at all — it jumps while veiled (see veiledRef) — and a
                      // wide neighbour slides on the fast-deceleration curve; a
                      // hover scales on the same curve. Never an overshoot: a
                      // release must not spring.
                      : `transform ${settle?.deltas.has(s.id) ? 'var(--dur-hover) var(--ease-settle)' : (dragging || settle !== null) && isDot ? '0s' : 'var(--dur-hover) var(--ease-out)'}, border-color var(--dur-hover) var(--ease-reveal), background-color var(--dur-hover) var(--ease-reveal), box-shadow var(--dur-hover) var(--ease-reveal), opacity var(--dur-hover) var(--ease-reveal)`,
                  // Four mutually exclusive transform states: the pill in hand
                  // (under the cursor), a dropped pill gliding home, a neighbour
                  // stepping aside, or a plain hover.
                  transform: isBeingDragged
                    ? undefined
                    : settle?.deltas.has(s.id)
                      ? `translateX(${settle.phase === 'hold' ? settle.deltas.get(s.id) : 0}px)`
                      : dragging && isDot
                        // `--flow` is the shrink of the dot flowing around the
                        // pill in hand (rAF loop); React never sets it.
                        ? `translateX(${dragOffsets.get(s.id) ?? 0}px) scale(var(--flow, 1))`
                        : dragOffsets.has(s.id)
                          ? `translateX(${dragOffsets.get(s.id)}px)`
                          : settle !== null && isDot
                            // Through the settle too: at the drop the dots kept
                            // `--flow` but lost the transform that applied it, so
                            // a half-shrunk dot popped to full size under the
                            // gliding pill while its ghost was still shrinking
                            // (probed 2026-09-03, R9: 10px of contact at release).
                            ? 'scale(var(--flow, 1))'
                            : (isHovered && !isActive) ? 'scale(1.02)' : undefined,
                  transformOrigin: (dragging || settle !== null) && isDot ? 'var(--flow-origin, center)' : undefined,
                  // The 3px focus outline (globals.css) reads as a bright ring
                  // around the thing you are dragging. Suppressed in hand.
                  zIndex: settle?.heldId === s.id ? 10 : undefined,
                  // The dropped pill keeps the twin's lift while it glides home,
                  // then the shadow eases into the active glow — no pop at the
                  // handoff from twin to real pill.
                  boxShadow: settle?.heldId === s.id
                    ? '0 8px 20px rgba(0,0,0,0.35)'
                    : (!forceSingle && isActive) ? GLOW_SHADOW[color] : undefined,
                  cursor: 'default',
                }}
                onTransitionEnd={settle?.heldId === s.id ? () => setSettle(null) : undefined}
              >
                {pillBody}
              </button>
              </Tooltip>
              {isBeingDragged && dragLeft !== null && (
                // The twin: the pill in hand, drawn at the cursor. NO transition
                // on its position — a 150ms ease there made the pill trail the
                // pointer like it was on a rubber band. pointer-events off so
                // the pointerup lands on the bar that holds capture.
                <div
                  aria-hidden
                  className={`${pillClass} shrink-0 cursor-grabbing`}
                  style={{
                    // Mount-only (see twinMount): the rAF loop owns both after.
                    width: (twinMount.current ??= { left: dragLeft, width: pillElement(s.id)?.getBoundingClientRect().width }).width,
                    position: 'absolute',
                    left: twinMount.current.left,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    zIndex: 10,
                    pointerEvents: 'none',
                    boxShadow: '0 8px 20px rgba(0,0,0,0.35)',
                    transition: 'box-shadow var(--dur-hover) var(--ease-reveal)',
                    // Below the row ('html-drag') the carried ghost is the
                    // pill in hand; the twin waits, unseen, in the row.
                    visibility: carried ? 'hidden' : undefined,
                  }}
                >
                  {pillBody}
                </div>
              )}
              {isBeingDragged && carried && createPortal(
                // The carried ghost: the pill in hand once it has left the row
                // ('html-drag'). Positioned by placeCarried, straight to the
                // DOM, per dragover. Nothing may click through to it.
                <div
                  ref={carriedEl}
                  aria-hidden
                  className={`${pillClass} border-edge bg-panel cursor-grabbing`}
                  style={{
                    position: 'fixed',
                    left: 0,
                    top: 0,
                    transform: `translate(${carriedPos.current.x - grabOffsetInPill.current.x}px, ${carriedPos.current.y - grabOffsetInPill.current.y}px)`,
                    zIndex: 9999,
                    pointerEvents: 'none',
                    boxShadow: '0 8px 20px rgba(0,0,0,0.35)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <SessionDot color={color} isActive={isActive} />
                  <span className="session-pill__label text-xs font-medium text-fg-2"><span className="session-pill__name">{s.name}</span></span>
                </div>,
                document.body,
              )}
            </React.Fragment>
          );
        })}
        {phoneDetails && <PhoneSessionDetails id={phoneDetails.id} name={phoneDetails.name} onClose={() => setPhoneDetails(null)} />}
        {renameId && <SessionRenameDialog id={renameId} name={sessions.find((s) => s.id === renameId)?.name ?? 'Untitled session'} onClose={() => setRenameId(null)} />}
        {form.warnings}
        {pillMenu && (
          <ContextMenu x={pillMenu.x} y={pillMenu.y} entries={pillMenuEntries} onClose={() => setPillMenu(null)} />
        )}
        {/* END of the per-pill map — everything below is the strip's tail. */}
        {/* Overflow count: sessions open in this window that the strip couldn't fit.
            Purely an indicator — clicking the trigger (or this badge) opens the full list. */}
        {sessions.length - visibleSessions.length > 0 && !phone && (
          <Tooltip text={`${sessions.length - visibleSessions.length} more session${sessions.length - visibleSessions.length === 1 ? '' : 's'}`}>
          <button
            onClick={handleMenuToggle}
            className="inline-flex items-center justify-center min-w-4.5 h-4 px-1 ml-1 rounded-full bg-inset text-fg-2 text-3xs font-semibold leading-none hover:bg-well transition-colors"
            aria-label={`${sessions.length - visibleSessions.length} more sessions`}
          >
            +{sessions.length - visibleSessions.length}
          </button>
          </Tooltip>
        )}

        {/* ── Dropdown trigger ───────────────────────────── */}
        {/* The phone has no arrow (a full-screen menu, not a dropdown): no box, so the name ends where its text does. */}
        <div ref={menuRef} className={phone ? 'hidden' : undefined}>
          <Tooltip text="All sessions">
          <button
            ref={triggerBtnRef}
            onClick={phone ? undefined : handleMenuToggle}
            aria-label={phone && hiddenCount > 0 ? `All sessions (${hiddenCount} more)` : undefined}
            className={`flex items-center justify-center gap-0.5 h-5 ${phone ? '-ml-1' : 'ml-1'} rounded-sm ${phone ? '' : 'hover:bg-inset'} transition-colors text-fg-muted hover:text-fg-2 w-5`}
          >
            <svg className={`w-3 h-3 shrink-0 transition-transform ${menuOpen ? 'rotate-180' : ''} ${phone ? 'hidden' /* phone layout: a full-screen menu, not a dropdown, so no arrow */ : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          </Tooltip>
        </div>
      </div>

      {/* ── Dropdown menu (portal — escapes overflow-hidden + backdrop-filter) ── */}
      {(menuOpen || menuLeaving) && createPortal(
        <>
        <div
          ref={dropdownRef}
          {...menuSwipe}
          // The phone layout's full-screen menu: globals.css keeps sideways touches inside it for the closing swipe.
          data-phone-menu={phone ? '' : undefined}
          // P-8 (2026-08-28): w-72 was too narrow for a name and its project side by
          // side; 24rem fits both, 88vw keeps it inside a phone. session-menu: class
          // hook only, for the 'float' chrome style's matching surface (float-chrome.css).
          className={`session-menu glass-overlay overlay-no-drag fixed flex flex-col w-[min(24rem,88vw)] bg-panel border border-edge rounded-lg shadow-lg z-[9000] overflow-hidden${phone ? ' phone-page' : ''}`}
          style={phone ? phoneMenuStyle(menuLeaving, menuCovered, menuEntry) : (() => {
            const triggerRect = triggerBtnRef.current?.getBoundingClientRect();
            const pillRect = pillBarRef.current?.getBoundingClientRect();
            const pillCenter = pillRect
              ? pillRect.left + pillRect.width / 2
              : undefined;
            // Half the rendered width, which is min(384px, 88vw) — the clamp below
            // keeps the menu on screen, so it has to track the real width.
            const halfDropdown = Math.min(384, window.innerWidth * 0.88) / 2;
            // WHY: a fixed 432px session list let its rows plus the New session
            // form run below short windows. Cap the complete menu at the space
            // below its trigger; the list is the flexing, scrollable portion.
            const belowTrigger = triggerRect
              ? `calc(100vh - ${triggerRect.bottom + 8}px - var(--kb-offset, 0px))`
              : 'calc(100vh - 8px - var(--kb-offset, 0px))';
            // Compute left-edge directly (no transform: translateX(-50%))
            // so backdrop-filter isn't broken by a persistent transform
            return {
              top: triggerRect ? triggerRect.bottom + 4 : 0,
              // Keep the menu content-sized so the form footer follows the
              // Create button. The form reads this cap and becomes its own
              // scroll region only when the available viewport is too short.
              height: undefined,
              maxHeight: `min(680px, ${belowTrigger})`,
              '--session-menu-available-height': `min(680px, ${belowTrigger})`,
              left: pillCenter != null
                ? Math.min(Math.max(0, pillCenter - halfDropdown), window.innerWidth - halfDropdown * 2)
                : `calc(50% - ${halfDropdown}px)`,
              animation: 'dropdown-in 120ms var(--ease-out) both',
            };
          })()}
        >
          <ScreenMark name="chat/sessions" />
          {phone && <WallpaperBackdrop />}
          {shiftNavActive.current && <ScreenMark name="chat/switcher" />}
          {phone && <ScreenMenuTop onClose={closeMenuList} onReopen={reopenMenuList} onNew={openNewForm} formOpen={showNewForm} />}
          {/* WHY a wrapper (phone only; `contents` elsewhere, so a computer's menu lays out exactly as before): everything
              between the head and the tab bar is the page the bar pushes up under the head when it rises (PhoneTabBar,
              Destin 2026-12-10: "it should push the whole page above it upwards"). One box moves and fades as one. */}
          <div data-tab-push className={phone ? 'flex flex-col flex-1 min-h-0' : 'contents'}>
          <SessionMenuLists
            sessions={sessions} activeSessionId={activeSessionId} sessionStatuses={sessionStatuses} windowDirectory={windowDirectory}
            myWindowId={myWindowId} viewer={viewer} phone={phone} shiftNavIdx={shiftNavIdx} dragId={dragId} dragActive={dragActive}
            suppressClick={suppressClick} onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp}
            onSelectSession={onSelectSession} onCloseSession={onCloseSession} onReorderSessions={onReorderSessions}
            closeMenu={closeMenuList} onRename={setRenameId} cardActions={activeCardActions} onPastDetails={pastCardDetails}
          />

          {!phone /* phone menu: its tapered line is drawn above the tiles */ && <div className="border-t border-edge" />}

          <SessionMenuFooter
            form={form} showNewForm={showNewForm} closeForm={() => setShowNewForm(false)} openNewForm={openNewForm} closeMenu={closeMenuList}
            phone={phone} viewer={viewer} detachAvailable={detachAvailable} launchInNewWindow={launchInNewWindow}
            setLaunchInNewWindow={setLaunchInNewWindow} onCreate={handleCreate} onOpenResumeBrowser={onOpenResumeBrowser}
          />
          </div>
          {phone && drawerFooter}
        </div>
        </>,
        document.getElementById('root')! // Portal to #root (not body) so
        // backdrop-filter can sample the compositing tree for live content blur
      )}

    </>
  );
}
