// The All sessions menu's two lists: this window's chats (reorder, rename, close) and other windows' chats.
import React, { useState, useCallback, useLayoutEffect } from 'react';
import { type SwitchCause } from '../../state/switch-marks';
import { SessionStatusColor } from '../StatusDot';
import { SectionLabel } from '../ui';
import { ScreenMenuPrevious, useScreenMenuQuery, matchesScreenQuery } from '../header/phone-screen-menu';
import { isPastTabId } from '../../state/past-chat-reader';
import { openPreviousChat } from '../mesh/phone-past-chat';
import { isAndroid } from '../../platform';
import { sessionRuntimeLabel } from '../header/session-runtime-label';
import { useScrollFade } from '../../hooks/useScrollFade';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import { useSessionMetaView } from '../../state/session-meta-view';
import type { TagRecord } from '../../../shared/tags';
import { dragCarriesSession, readSessionDrag, writeSessionDrag, beginLocalSessionDrag, endLocalSessionDrag } from '../../session-drag-model';
import { isWatchedChat } from '../../state/watch-state';
import { namingApi } from '../assistant-settings/naming-api';
import { PhoneSessionCard, PhoneCardGroup, type PhoneCardActions } from '../header/phone-session-card';
import { NOT_AVAILABLE } from '../../utils/project-availability';
import { DragGrip, SessionName, StatusPill, projectFolderName, type SessionEntry, type WindowDirectory } from '../header/session-marks';
import { SessionRowBody, RowCloseButton } from '../header/session-menu-row';

/** An open chat as a phone-menu card (header/phone-session-card.tsx). Reads its pin, tags and note from the shared
 *  display copy, as the desktop row's marks do, so a reopen draws them on its first frame. */
const ActivePhoneCard = React.memo(function ActivePhoneCard({ s, color, current, tagsById, actions }: {
  s: SessionEntry; color: SessionStatusColor; current: boolean; tagsById: Map<string, TagRecord>; actions: PhoneCardActions;
}) {
  const meta = useSessionMetaView(s.id);
  const rt = sessionRuntimeLabel(s);
  const model = {
    id: s.id,
    name: s.name,
    folder: s.projectNotHere ? `${projectFolderName(s)} ${NOT_AVAILABLE}` : projectFolderName(s),
    model: rt.text.split(' · ').pop(),
    modelIcon: rt.icon,
    modelColor: rt.color,
    status: { color, isActive: current, pill: <StatusPill color={color} isActive={current} lastMessageAt={s.lastMessageAt} note={s.note} /> },
    pinned: !!meta.flags.priority,
    tags: [...meta.tags].map((id) => tagsById.get(id)).filter((t): t is TagRecord => !!t),
    note: !!meta.note,
    complete: !!meta.flags.complete,
    current,
  };
  return <PhoneSessionCard model={model} actions={actions} />;
});

/** Both lists are one component because a row dragged out of "other windows" is dropped on this window's. */
export function SessionMenuLists({ sessions, activeSessionId, sessionStatuses, windowDirectory, myWindowId, viewer, phone, shiftNavIdx, dragId,
  dragActive, suppressClick, onPointerDown, onPointerMove, onPointerUp, onSelectSession, onCloseSession, onReorderSessions, closeMenu,
  onRename, cardActions, onPastDetails }: {
  sessions: SessionEntry[];
  activeSessionId: string | null;
  sessionStatuses?: Map<string, SessionStatusColor>;
  windowDirectory?: WindowDirectory | null;
  myWindowId?: number | null;
  viewer?: boolean;
  phone: boolean;
  shiftNavIdx: number;
  /** The row the pointer path holds (use-pill-drag). */
  dragId: string | null;
  dragActive: boolean;
  suppressClick: React.RefObject<boolean>;
  onPointerDown: (e: React.PointerEvent, sessionId: string) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: (e: React.PointerEvent) => void;
  onSelectSession: (id: string, cause?: SwitchCause, ev?: { timeStamp?: number; type?: string; detail?: number }) => void;
  onCloseSession: (id: string, name?: string) => void;
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  closeMenu: () => void;
  onRename: (id: string) => void;
  cardActions: PhoneCardActions;
  onPastDetails: (id: string, name: string) => void;
}) {
  const tagsById = useTagRegistry().byId;
  const screenQuery = useScreenMenuQuery(); // the full-screen menu's search box filters open rows too
  const sessionListRef = useScrollFade<HTMLDivElement>();
  // On opening only: with many chats the current one can sit past the list's bottom edge.
  useLayoutEffect(() => {
    const list = sessionListRef.current;
    const row = Array.from(list?.querySelectorAll<HTMLElement>('[data-session-id]') ?? []).find((r) => r.dataset.sessionId === activeSessionId);
    // 24px: the edge fade dims the last part of the list.
    // WHY scrollTop, not scrollIntoView: that also scrolls whatever holds the menu.
    if (list && row && row.offsetTop + row.offsetHeight > list.clientHeight - 24) list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Drop-target highlight for the "sessions in this window" list while a
  // "sessions in other windows" row (native HTML5 drag, see below) is over it.
  const [peerDropActive, setPeerDropActive] = useState(false);
  // Reordering INSIDE the All Sessions menu, by the same native drag the peer
  // rows use. WHY a second system rather than the pointer path the pill bar
  // uses: that path picks a target slot from the cursor's clientX against the
  // PILL BAR's geometry and ignores Y entirely ("Y is ignored on purpose",
  // handlePointerMove) — so in a vertical list the one gesture the list invites
  // could never land anywhere, and a sideways drag reordered against pills the
  // dropdown isn't even near. `menuDragId` is the row in hand; `menuDropIndex`
  // is the insertion slot (0…sessions.length) the line is drawn at.
  const [menuDragId, setMenuDragId] = useState<string | null>(null);
  const [menuDropIndex, setMenuDropIndex] = useState<number | null>(null);
  const endMenuDrag = useCallback(() => { setMenuDragId(null); setMenuDropIndex(null); setPeerDropActive(false); }, []);

  return (
    <>
      {/* Android only ever has one window, so the "in this window" scoping label is meaningless there */}
      {sessions.length > 0 && (!isAndroid() || phone) && (
        <>
              {/* SectionLabel: the design guide's section heading.
                  Margin, not padding (px-3 pt-1.5) — SectionLabel owns only
                  margin/layout (design lint no-restyle), and margin keeps
                  this a flat sibling of the list below (chat-tab-strip.test.tsx
                  finds it via `heading.nextElementSibling`). */}
          {/* WHY hidden when empty on the phone: the phone now opens on a past chat with nothing running (App,
              open-on-last-chat), so an empty "Active sessions" heading over nothing became the usual sight. */}
          {!(phone && sessions.filter((x) => !isPastTabId(x.id)).length === 0) && (
          <SectionLabel className="mx-3 mt-1.5">{viewer ? 'All sessions' : phone ? 'Active sessions' : 'Sessions in this window'}</SectionLabel>
          )}
        </>
      )}
      {/* WHY: This is the menu's flexible middle. With the menu capped to
          the available screen height above, it shrinks first (roughly five
          rows on short windows) and scrolls before its New session controls
          can be pushed past the bottom edge. */}
      {sessions.length > 0 && (
        <div
          ref={sessionListRef}
          className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1"
          // Lets a "sessions in other windows" row be dragged into this window's list (the same dragAdopt() as
          // the header's cross-window drop, as an in-page drag). Deliberately separate from the pointer reorder
          // system (session-strip-motion.md).
          style={{
            // 316px: six ~48px rows plus half a seventh, so the cut-off row says "scroll for more". 55vh wins on
            // short windows. Phone shapes own their height.
            maxHeight: phone ? undefined : 'min(316px, 55vh)',
            background: peerDropActive ? 'color-mix(in srgb, var(--accent) 12%, transparent)' : undefined,
          }}
          onDragOver={(e) => {
            if (!dragCarriesSession(e.dataTransfer)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            // A row from THIS list is a reorder — the rows draw their own
            // insertion line, and lighting the whole list as a drop target
            // would say "adopt", which is the wrong promise. WHY we read
            // state instead of the drag's payload: dataTransfer.getData is
            // deliberately blank during dragover (only `types` is legible),
            // so which session is in hand is knowable only from the
            // dragstart that set it — and that is always this window's.
            if (menuDragId) return;
            if (!peerDropActive) setPeerDropActive(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) {
              setPeerDropActive(false);
              setMenuDropIndex(null);
            }
          }}
          onDrop={(e) => {
            const sessionId = readSessionDrag(e.dataTransfer);
            if (!sessionId) return;
            e.preventDefault();
            const insertAt = menuDropIndex;
            setPeerDropActive(false);
            setMenuDropIndex(null);
            setMenuDragId(null);
            // Ownership decides the route, read from the dropped payload
            // rather than the in-flight state: a session already in this
            // list is a reorder, anything else came from another window
            // and is an adoption.
            const from = sessions.findIndex((x) => x.id === sessionId);
            if (from < 0) {
              (window as any).claude?.detach?.dragAdopt?.({ sessionId });
              return;
            }
            if (insertAt === null || !onReorderSessions) return;
            // insertAt is a slot in the list AS SHOWN; onReorderSessions
            // splices the row out first, so a slot after the row's own
            // position shifts down by one. Both slots either side of the
            // row it came from are where it already is.
            const to = insertAt > from ? insertAt - 1 : insertAt;
            if (to !== from) onReorderSessions(from, to);
          }}
        >
          {/* Phone: the chats are cards (header/phone-session-card.tsx); the desktop keeps its rows. */}
          {React.createElement((phone ? PhoneCardGroup : 'div') as any, phone ? {} : { className: 'py-1' },
          sessions.map((s, idx) => {
            // A past chat's tab (App) is read, not open: it is not listed with the open sessions.
            if (isPastTabId(s.id)) return null;
            if (phone && !matchesScreenQuery(s.name, screenQuery)) return null;
            const color = sessionStatuses?.get(s.id) || 'gray';
            if (phone) return <ActivePhoneCard key={s.id} s={s} color={color} current={s.id === activeSessionId} tagsById={tagsById} actions={cardActions} />;
            const isBeingDragged = dragId === s.id && dragActive;   // see dragActive
            return (
              <div
                key={s.id}
                data-session-idx={idx}
                data-session-id={s.id}
                ref={shiftNavIdx === idx ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                onPointerDown={(e) => onPointerDown(e, s.id)}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                // Half a row decides the slot: above the midline the row in
                // hand lands before this one, below it lands after. Only
                // while a row from THIS list is in hand — a peer window's
                // row is an adoption, which has no position to choose.
                onDragOver={(e) => {
                  if (!menuDragId || !dragCarriesSession(e.dataTransfer)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenuDropIndex(e.clientY < r.top + r.height / 2 ? idx : idx + 1);
                }}
                // Active uses bg-accent/10, not bg-inset, which is also the hover fill.
                className={`relative flex items-center pr-1 group/row select-none touch-pan-y ${
                  menuDragId === s.id ? 'opacity-40 ' : ''
                }${
                  shiftNavIdx === idx
                    ? 'bg-accent/20 text-fg'
                    : s.id === activeSessionId
                      ? 'bg-accent/10 text-fg'
                      : 'text-fg-dim hover:bg-inset hover:text-fg'
                } ${isBeingDragged ? 'opacity-30' : ''}`}
                style={{
                  animation: `row-fade-in 100ms ease both`,
                  animationDelay: `${idx * 20}ms`,
                  // steps(4) inline, not via the .stepped-hover utility: an
                  // inline transition cannot be overridden by a stylesheet
                  // rule without !important. Users scan this list top-to-
                  // bottom to pick a session, so every row's fade fires in
                  // one sweep, inside a .glass-overlay backdrop-filter.
                  transition: 'opacity 150ms steps(4), background 150ms steps(4)',
                  cursor: 'default',
                }}
              >
                {/* Where the row in hand will land. Drawn on the row above
                    the slot, or under the last row for the final slot, so
                    the line sits between rows without a spacer element of
                    its own perturbing the list's layout mid-drag. */}
                {menuDragId && menuDropIndex === idx && (
                  <span className="absolute left-0 right-0 top-0 h-0.5 bg-accent rounded-full pointer-events-none" />
                )}
                {menuDragId && menuDropIndex === idx + 1 && idx === sessions.length - 1 && (
                  <span className="absolute left-0 right-0 bottom-0 h-0.5 bg-accent rounded-full pointer-events-none" />
                )}
                {/* Drag grip — visible on hover, and the handle itself: it
                    is the native draggable, so the browser owns the gesture
                    (handlePointerDown steps aside for it by the data
                    attribute). Hidden on Android, which has no drag. */}
                <span
                  data-menu-drag-grip
                  draggable={!isAndroid() && !viewer}
                  onDragStart={(e) => {
                    writeSessionDrag(e.dataTransfer, s.id);
                    // Keeps the chat area from offering to open it in a new window.
                    if (isWatchedChat(s.id)) beginLocalSessionDrag({ sessionId: s.id, lone: true });
                    e.dataTransfer.effectAllowed = 'move';
                    // Drag the whole row, not the ten-pixel grip: the grip
                    // alone gives the cursor nothing to aim a list slot with.
                    const row = e.currentTarget.closest('[data-session-id]') as HTMLElement | null;
                    const r = row?.getBoundingClientRect();
                    if (row && r) { try { e.dataTransfer.setDragImage(row, e.clientX - r.left, e.clientY - r.top); } catch { /* no picture, drag still works */ } }
                    setMenuDragId(s.id);
                  }}
                  onDragEnd={() => { endLocalSessionDrag(); endMenuDrag(); }}
                  // Phone rows drop the grip: a hover handle whose width pushes text off the heading's edge.
                  className={`shrink-0 flex items-center pl-1.5 transition-opacity ${isAndroid() || viewer || phone ? 'hidden' : 'opacity-0 group-hover/row:opacity-100 cursor-grab active:cursor-grabbing'}`}
                >
                  <DragGrip />
                </span>
                {/* A <div role="button"> rather than a <button>, for the
                    same reason SkillCard's root is one: the rename pencil
                    below is a real <button> and must not be nested inside
                    another. Clicking the row — the name included — still
                    selects the session; only the pencil does anything else.
                    Keyboard parity is the onKeyDown, which a native button
                    gave for free. */}
                <div
                  role="button"
                  tabIndex={0}
                  aria-label={s.name}
                  onClick={(e) => { if (!suppressClick.current) { onSelectSession(s.id, 'menu', e); closeMenu(); } }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    // Space scrolls the menu otherwise, and Enter would
                    // fall through to whatever else is listening.
                    e.preventDefault();
                    if (!suppressClick.current) { onSelectSession(s.id, 'menu', e); closeMenu(); }
                  }}
                  // px-3 on phone rows: the heading is mx-3, so rows start and end 12px in.
                  className={`flex-1 text-left ${phone ? 'px-3' : 'pl-1 pr-1.5'} py-1.5 flex items-center min-w-0 cursor-pointer`}
                >
                  <SessionRowBody
                    session={s} color={color} isActive={s.id === activeSessionId} tagsById={tagsById}
                    folderClassName={phone ? 'min-w-[4.5rem]' : ''} runtimeMaxWidth="max-w-[55%]"
                    name={
                      // The pencil sits with the name, not at the row's right edge: the name stays a
                      // switch-to-this-session target.
                      <span className="flex-1 min-w-0 flex items-center gap-1.5">
                        <span className="min-w-0 truncate"><SessionName name={s.name} /></span>
                        {namingApi() && (
                          <button
                            type="button"
                            aria-label={`Rename ${s.name}`}
                            aria-haspopup="dialog"
                            className="shrink-0 text-fg-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-accent rounded-sm"
                            // The row is the drag source; without this a
                            // press on the pencil starts dragging the
                            // session instead of arming the click.
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => { e.stopPropagation(); closeMenu(); onRename(s.id); }}
                          >
                            <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                              <path d="M12 20h9" />
                              <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                            </svg>
                          </button>
                        )}
                      </span>
                    }
                  />
                </div>
                <RowCloseButton
                  // Close the dropdown so the CloseSessionPrompt isn't competing with it.
                  onClick={(e) => { e.stopPropagation(); if (!suppressClick.current) { closeMenu(); onCloseSession(s.id, s.name); } }}
                  onPointerDown={(e) => e.stopPropagation()}
                />
              </div>
            );
          }))}
          {phone && <ScreenMenuPrevious openIds={new Set(sessions.flatMap((x) => [x.id, x.name]))} onDetails={onPastDetails} onOpen={openPreviousChat /* read first; the menu stays open under it (past-chat-reader.ts) */} />}
        </div>
      )}

      {/* Sessions in other windows — only shown when the detach subsystem
          reports peer windows owning sessions. Selecting one tells main
          to focus that window and switch its active session. */}
      {(() => {
        // Defensive: a partial windowDirectory payload (missing `sessions`
        // on a peer window entry) must not crash SessionStrip — it lives
        // in the main App tree above the Game ErrorBoundary, so a throw
        // falls through to RootErrorBoundary and wipes chat state.
        const remoteGroups = (windowDirectory?.windows ?? [])
          .filter((w) => w.window.id !== myWindowId)
          .map((w) => ({
            label: w.window.label,
            windowId: w.window.id,
            sessions: w.sessions ?? [],
          }))
          .filter((g) => g.sessions.length > 0);
        if (remoteGroups.length === 0) return null;
        // Mirrors the card markup of the "this window" rows so the two read as one list; the click target and the
        // "→ window" tag differ. Drag adopts the session into this window, close destroys it (session:destroy takes
        // any session id).
        let remoteIdx = 0;
        return (
          <>
            <div className={phone ? 'tapered-rule' /* phone menu: tapered, D-2 */ : 'border-t border-edge'} />
            {/* Margin, not padding — see the sibling label above for why. */}
            <SectionLabel className="mx-3 mt-1.5">Sessions in other windows</SectionLabel>
            {/* WHY: Peer windows can hold an unbounded number of sessions.
                Keep this group inside the same scrolling middle as local
                sessions, so it cannot hide the New session actions below. */}
            <div className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1 py-1">
              {remoteGroups.flatMap((g) =>
                g.sessions.map((s) => {
                  const color = sessionStatuses?.get(s.id) || 'gray';
                  const idx = remoteIdx++;
                  return (
                    <div
                      key={s.id}
                      draggable
                      onDragStart={(e) => {
                        writeSessionDrag(e.dataTransfer, s.id);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      // A drag abandoned outside any drop target still has
                      // to put the list's highlight back.
                      onDragEnd={endMenuDrag}
                      className="relative flex items-center pr-1 group/row select-none touch-pan-y text-fg-dim hover:bg-inset hover:text-fg"
                      style={{
                        animation: `row-fade-in 100ms ease both`,
                        animationDelay: `${idx * 20}ms`,
                        transition: 'opacity 150ms steps(4), background 150ms steps(4)',
                      }}
                    >
                      {/* Drag grip — visible on hover. Drag this row onto the
                          "sessions in this window" list above to claim it. */}
                      <span className="shrink-0 flex items-center pl-1.5 transition-opacity opacity-0 group-hover/row:opacity-100 cursor-grab">
                        <DragGrip />
                      </span>
                      <button
                        onClick={() => {
                          (window as any).claude?.detach?.focusAndSwitch?.({ windowId: g.windowId, sessionId: s.id });
                          closeMenu();
                        }}
                        className="flex-1 text-left pl-1 pr-1.5 py-1.5 flex items-center min-w-0"
                      >
                        <SessionRowBody
                          session={s} color={color} isActive={false} tagsById={tagsById} runtimeMaxWidth="max-w-[35%]"
                          name={<span className="flex-1 min-w-0"><SessionName name={s.name} /></span>}
                          trailing={
                            <span className="ml-auto shrink-0 text-3xs text-fg-muted whitespace-nowrap flex items-center gap-1">
                              <span>→</span>
                              <span>{g.label}</span>
                            </span>
                          }
                        />
                      </button>
                      <RowCloseButton
                        onClick={(e) => {
                          e.stopPropagation();
                          closeMenu();
                          onCloseSession(s.id, s.name);
                        }}
                      />
                    </div>
                  );
                }),
              )}
            </div>
          </>
        );
      })()}
    </>
  );
}
