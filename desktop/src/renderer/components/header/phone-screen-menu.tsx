// Phone menu alternative (youcoded-dev docs/active/design/2026-11-04-narrow-screens/
// phone-menu.json, 2026-11-28). Destin: "the session selection/creation menu becomes a
// full-screen display ... work more like the traditional gpt/claude/gemini apps that just
// show all prior sessions in a grouped 'Previous Sessions' section under the 'Active
// Sessions'". Built as THE phone layout on 2026-12-06 (hooks/use-phone-layout.ts).
//
// WHY its own file: SessionStrip.tsx is already very long, so the strip only PLACES
// these pieces (the top, the past chats and the search filter); everything else is here.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, CloseButton, SectionLabel, TextInput, Toggle } from '../ui';
import type { TagRecord } from '../../../shared/tags';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import { resolveModelBrand } from '../provider-brand';
import { PhoneSessionCard, PhoneCardGroup, type PhoneCardActions, type PhoneCardModel } from './phone-session-card';
import { PHONE_CARDS, PHONE_PLACES } from './phone-menu-options';
import { CARD_LEVEL_1 } from '../ui/cardLevels';
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';
import { useBackReturn } from '../../hooks/use-esc-close';
import { ThemeWordmark } from '../brand/theme-wordmark';
import { formatRelativeTime } from '../../utils/format-time';

// ── The search box's text ──────────────────────────────────────────────────
// WHY a tiny store, not state in SessionStrip: the box (top of the menu), the open-session
// rows and the past-chat list all read it, and keystroke state must not live in the strip
// (performance rule 5) — only these three readers redraw per letter.
let query = '';
const listeners = new Set<() => void>();
function setQuery(q: string) { query = q; listeners.forEach((l) => l()); }
function subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; }
export function useScreenMenuQuery(): string {
  return useSyncExternalStore(subscribe, () => query, () => '');
}
/** True when a chat's name matches what is typed (case ignored; empty matches all). */
export function matchesScreenQuery(name: string, q: string): boolean {
  return !q || name.toLowerCase().includes(q.trim().toLowerCase());
}

// ── Leaving the menu for a place ───────────────────────────────────────────
// D-2 (Destin: "a premium/polished scrolling effect where text/title of menu and the correct page
// fade in for selected page"). Tapping a place: its name fades in as the menu's title, the place
// opens UNDER the menu, and the menu fades away over it (220ms) — so the title changes first and
// the page appears through the fading menu instead of the menu blinking shut.
// D-2 round 5 (Destin: replace "Chats" with "Youcoded"): the menu is the app's home, so it is named for it.
const HOME_TITLE = 'YouCoded';
let title = HOME_TITLE;
const titleListeners = new Set<() => void>();
function setTitle(t: string) { title = t; titleListeners.forEach((l) => l()); }
function subscribeTitle(l: () => void) { titleListeners.add(l); return () => { titleListeners.delete(l); }; }
let closeMenu: (() => void) | null = null;
let menuBox: HTMLElement | null = null;
/** Called by a place's tile: retitle, open the place beneath, fade the menu out, then close it. */
// WHY kept after the menu unmounts: Back from a place reopens the menu (useBackReturn), and by then
// the menu, and its close function above, are gone.
let reopenMenu: (() => void) | null = null;
/** Back from a past chat's tab returns to the menu it was opened from (App). */
export function reopenPhoneMenu(): void { reopenMenu?.(); }
let forgetReturn: (() => void) | null = null;
// WHY three ways to leave (Destin, 2026-12-07: "the settings/pages/etc buttons and fade between pages is very
// odd"): retitling the menu to "Settings" while the chat list was still on screen named the wrong screen,
// and the slow fade showed both at once. None of the options retitles. PHONE_PLACES (phone-menu-options.ts):
//  a — the menu slides away to the left as the place opens under it, and slides back in on Back, the way
//      an Android app moves forward and back;
//  b — the place simply replaces the menu, no motion;
//  c — a short cross-fade, no retitle.
const SLIDE_MS = 200;
let returning = false;
function leaveMenuTo(label: string, open: () => void, backReturn: (reopen: () => void) => () => void) {
  void label;
  // A tap during the motion must not open a second place.
  if (menuBox) menuBox.style.pointerEvents = 'none';
  forgetReturn = backReturn(() => { returning = true; reopenMenu?.(); });
  open();
  if (PHONE_PLACES === 'b' || !menuBox) { closeMenu?.(); return; }
  const ms = PHONE_PLACES === 'a' ? SLIDE_MS : 160;
  menuBox.style.transition = `opacity ${ms}ms var(--ease-out), transform ${ms}ms var(--ease-out)`;
  menuBox.style.opacity = '0';
  if (PHONE_PLACES === 'a') menuBox.style.transform = 'translateX(-24%)';
  window.setTimeout(() => closeMenu?.(), ms);
}
/** Look a, coming back: the menu slides in from the left, where it left to. */
function slideBackIn(box: HTMLElement | null) {
  if (!returning) return;
  returning = false;
  if (!box || PHONE_PLACES !== 'a') return;
  box.style.transition = 'none';
  box.style.transform = 'translateX(-24%)';
  box.style.opacity = '0';
  requestAnimationFrame(() => requestAnimationFrame(() => {
    box.style.transition = `opacity ${SLIDE_MS}ms var(--ease-out), transform ${SLIDE_MS}ms var(--ease-out)`;
    box.style.transform = '';
    box.style.opacity = '';
  }));
}

/** Height of the floating search + New session block (8px + two 30px controls + a 6px gap). The
 *  list ends in a spacer of this height (ScreenMenuPrevious) so its last row can scroll clear. */
const ACTIONS_H = 74;

/** The menu's head is the shared popup header itself (Dialog.tsx's `dialog-header` classes at phone
 *  size, so Dialog.css draws the same tapered line under it): the Title heading at left, the ✕ at
 *  right. D-2 round 5 (Destin: "is this header styling/font/etc consistent with other menus?").
 *  Search and New session no longer sit under it: they float over the foot of the list (below). */
export function ScreenMenuTop({ onClose, onReopen, onNew, formOpen = false }: { onClose: () => void; onReopen: () => void; onNew?: () => void; formOpen?: boolean }) {
  const q = useScreenMenuQuery();
  const t = useSyncExternalStore(subscribeTitle, () => title, () => HOME_TITLE);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    closeMenu = onClose;
    reopenMenu = onReopen;
    // The menu is open again (by Back or the ☰): the way back from the last place is spent.
    forgetReturn?.(); forgetReturn = null;
    menuBox = ref.current?.closest('.session-menu') as HTMLElement | null;
    slideBackIn(menuBox);
    // A fresh search and title each time the menu opens.
    return () => { setQuery(''); setTitle(HOME_TITLE); closeMenu = null; menuBox = null; };
  }, [onClose, onReopen]);
  return (
    <>
      <div ref={ref} className="dialog-header flex items-center justify-between gap-2 shrink-0 min-h-12 px-3 py-2" style={{ order: -2 }}>
        {/* key: a new title remounts and fades in (row-fade-in, globals.css) instead of snapping. */}
        {/* WHY the logo, not a heading (Destin, 2026-12-07: "\"youcoded\" at the top should be in brand
            styling … theme-derived gradient, kinda like the different color variants on our site"). */}
        <h2 key={t} className="text-base font-semibold text-fg truncate" style={{ animation: 'row-fade-in 180ms var(--ease-out) both' }}>{t === HOME_TITLE ? <ThemeWordmark className="text-xl" /> : t}</h2>
        <CloseButton onClick={onClose} label="Close menu" />
      </div>
      {/* D-2 round 5 (Destin: "pinning the new session button and search bar at the bottom floating
          above the chat list (chats scroll under button) … height/width of the search bar to match
          the new session button … reduce the spacing/gap between the two"). Pulled up over the list's
          foot by its own height; order 1 puts it after the list and before the tiles (also order 1,
          later in the page). Round 6 (Destin: "these should both be smaller … making search smaller to
          match new session … the session cards should scroll behind these buttons and only fade closer
          to the bottom divider line"): no backing of its own — rows show between and around the two
          and fade only in the list's own edge fade, which ends at the line above the tiles. Both are
          New session's normal height (30px); the search box's text stays 16px on phones (globals.css:
          smaller makes iOS zoom the page on focus), so its padding gives way instead. */}
      {/* WHY hidden while the form is open (Destin, 2026-12-07: "when i have pressed new session and
          the new session menu is open, the button and search should not be visible"): they act on the
          list, which the form has replaced, and they floated over the form's own fields. */}
      {!formOpen && <div className="relative z-10 shrink-0 px-4 pt-2 flex flex-col gap-1.5" style={{ order: 1, marginTop: -ACTIONS_H, height: ACTIONS_H }}>
        <TextInput type="search" value={q} onChange={(e) => setQuery(e.target.value)} placeholder="Search chats" aria-label="Search chats" className="w-full h-7.5 py-0" />
        <Button variant="primary" size="md" className="w-full h-7.5" onClick={onNew}>+ New session</Button>
      </div>}
    </>
  );
}

export interface PlaceTile { key: string; label: string; icon: React.ReactNode; dot?: string | null; onOpen: () => void }

/** D-2 (Destin: "settings appear as a normal icon next to projects/pages/etc. and keep pinnable
 *  pages in the list as their own icons"): one row of boxed tiles at the foot of the menu —
 *  Projects, Pages, Games, each pinned page, then Settings. It scrolls sideways under the app's
 *  edge fade when it does not fit (design guide: a row never wraps at phone width). The tapered
 *  line above it is drawn by the session list (SessionStrip), as popups draw theirs. */
export function ScreenMenuPlaces({ tiles }: { tiles: PlaceTile[] }) {
  const backReturn = useBackReturn();
  // WHY Settings stands apart at the right in looks a and c (Destin, 2026-12-07: the tiles are "very odd"):
  // with Settings last in one scrolling row, a warning on it opened the row scrolled to its end, so
  // Projects, Pages and Games started cut off at the left edge. Fixed at the right, Settings and its dot
  // are always in view (D-2: "setting should be at the righthand side") and the row starts at Projects.
  const settings = tiles[tiles.length - 1]?.key === 'settings' && PHONE_PLACES !== 'b' ? tiles[tiles.length - 1] : null;
  const rest = settings ? tiles.slice(0, -1) : tiles;
  const go = (t: PlaceTile) => leaveMenuTo(t.label, t.onOpen, backReturn);
  const icon = (t: PlaceTile) => (
    // The warning dot sits on the icon itself (D-2: "the red status dot should be on the gear icon itself").
    <span className="relative shrink-0 [&_svg]:w-5 [&_svg]:h-5">
      {t.icon}
      {t.dot && <span className={`absolute -top-0.5 -right-1 w-2 h-2 rounded-full ${t.dot}`} />}
    </span>
  );
  // One line for every name: two-line names made the tiles uneven heights.
  const label = (t: PlaceTile) => <span className="max-w-full truncate text-2xs">{t.label}</span>;

  if (PHONE_PLACES === 'b') {
    // b — every place in a grid that wraps: nothing scrolls sideways or starts hidden.
    return (
      <div className="shrink-0 pt-2 pb-3 flex flex-col gap-2" style={{ order: 1 }}>
        <div className="tapered-rule" />
        <div role="group" aria-label="Places" className="grid grid-cols-4 gap-2 px-4">
          {tiles.map((t) => (
            <button key={t.key} type="button" onClick={() => go(t)}
              className={`${CARD_LEVEL_1} coarse-roomy flex flex-col items-center gap-1 px-1 py-2 text-fg-2 hover:text-fg hover:bg-inset transition-colors min-w-0`}>
              {icon(t)}{label(t)}
            </button>
          ))}
        </div>
      </div>
    );
  }

  // a — one card holding plain icon buttons (a dock), like the app's other tool rows; c — today's
  // boxed tiles. Both scroll sideways under the edge fade, with Settings fixed at the right.
  const dock = PHONE_PLACES === 'a';
  // WHY shared width in a (outside UX tester U1, 2026-12-07: the fifth place was cut off behind Settings with
  // nothing to say the row scrolls): the buttons split the row, 56px at the least, so five places and Settings
  // fit a 390px phone; only more pinned pages than that scroll.
  const btn = dock
    ? 'coarse-roomy relative flex-1 basis-0 min-w-14 flex flex-col items-center gap-1 px-1 py-2 rounded-md text-fg-2 hover:text-fg hover:bg-inset transition-colors'
    : `${CARD_LEVEL_1} coarse-roomy relative shrink-0 w-[4.5rem] flex flex-col items-center gap-1 px-1 py-2.5 text-fg-2 hover:text-fg hover:bg-inset transition-colors`;
  const button = (t: PlaceTile) => <button key={t.key} type="button" onClick={() => go(t)} className={btn}>{icon(t)}{label(t)}</button>;
  return (
    <div className="shrink-0 pt-2 pb-3 flex flex-col gap-2" style={{ order: 1 }}>
      {!dock && <div className="tapered-rule" />}
      <div role="group" aria-label="Places" className={dock ? `${CARD_LEVEL_1} mx-4 p-1 flex items-center` : 'flex items-center gap-2 px-4'}>
        <div className={`scroll-mask-x scroll-mask--chips flex-1 min-w-0 flex overflow-x-auto scrollbar-none ${dock ? '' : 'gap-2'}`}>
          {rest.map(button)}
        </div>
        {settings && (dock ? <div className="flex-none w-14 flex">{button(settings)}</div> : button(settings))}
      </div>
    </div>
  );
}

// projectSlug and provider: the reader and the restart need them (state/past-chat-reader.ts).
// flags/tags/note/lastUsedModel: the card shows them (session.browse already sends them, as Resume's cards read).
interface PastRow {
  sessionId: string; name: string; projectSlug: string; projectPath: string; lastModified: number; provider?: string;
  flags?: { complete?: boolean; priority?: boolean }; tags?: string[]; note?: string;
  lastUsedModel?: { modelId: string; providerType?: string };
}

// Day headings, like the phone apps: Today, Yesterday, then the date.
function dayLabel(ms: number, now: number): string {
  const day = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const diff = Math.round((day(now) - day(ms)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(ms).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
}

/** Every past chat not open now, newest first, grouped by day, filtered by the search box.
 *  Drawn INSIDE the session list's scroller so open and past chats scroll as one list.
 *  Fetched once per opening from the list the Resume page reads (session.browse, which already leaves
 *  out open chats).
 *  WHY useChunkedReveal (code review F6, 2026-12-07; renderer-lists rule): someone with 1,600 past chats
 *  must not get 1,600 rows built when the menu opens. 50 are drawn, more as the list nears its end. */
export function ScreenMenuPrevious({ openIds, onOpen, onDetails, onRename, onAllChats }: {
  openIds: ReadonlySet<string>; onOpen: (row: PastRow) => void;
  onDetails?: (id: string, name: string) => void; onRename?: (id: string, name: string) => void; onAllChats?: () => void;
}) {
  const [rows, setRows] = useState<PastRow[] | null>(null);
  // WHY hidden by default (walkthrough W-2, Destin: "what about the hidden complete session rows and the
  // \"show complete\" options"): as in Resume, a chat marked complete leaves the list until Show complete is on.
  const [showComplete, setShowComplete] = useState(false);
  const q = useScreenMenuQuery();
  const registry = useTagRegistry();
  useEffect(() => {
    let live = true;
    void (window as any).claude.session.browse().then((all: PastRow[]) => {
      if (!live) return;
      setRows(all.filter((r) => !openIds.has(r.sessionId)).sort((a, b) => b.lastModified - a.lastModified));
    }).catch(() => { if (live) setRows([]); });
    return () => { live = false; };
    // Once per opening: the menu remounts this on every open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Marking one complete here hides it at once (Resume keeps it in view until the list changes; on a phone
  // the card's own button is the only feedback, so the card leaving is the answer).
  const setComplete = useCallback((id: string, next: boolean) => {
    void (window as any).claude?.session?.setFlag?.(id, 'complete', next);
    setRows((rs) => rs && rs.map((r) => (r.sessionId === id ? { ...r, flags: { ...r.flags, complete: next } } : r)));
  }, []);
  const matching = useMemo(
    () => (rows ?? []).filter((x) => (showComplete || !x.flags?.complete) && matchesScreenQuery(x.name, q)),
    [rows, q, showComplete],
  );
  // Root null = the viewport: the observer still sees the session list's own scroller clip the sentinel.
  const root = useRef<HTMLElement | null>(null);
  const { visible, hasMore, sentinelRef } = useChunkedReveal(matching, { resetKey: `${q}|${showComplete}`, rootRef: root });
  const groups = useMemo(() => {
    const now = Date.now();
    const out: { label: string; rows: PastRow[] }[] = [];
    for (const r of visible) {
      const label = dayLabel(r.lastModified, now);
      if (out.length === 0 || out[out.length - 1].label !== label) out.push({ label, rows: [] });
      out[out.length - 1].rows.push(r);
    }
    return out;
  }, [visible]);
  // One stable actions object for every memoised card; the handlers read the latest props through a ref.
  const latest = useRef({ rows, onOpen, onDetails, onRename, setComplete });
  latest.current = { rows, onOpen, onDetails, onRename, setComplete };
  const actions = useMemo<PhoneCardActions>(() => ({
    open: (id) => { const r = latest.current.rows?.find((x) => x.sessionId === id); if (r) latest.current.onOpen(r); },
    details: (id) => { const r = latest.current.rows?.find((x) => x.sessionId === id); if (r) latest.current.onDetails?.(id, r.name); },
    rename: (id) => { const r = latest.current.rows?.find((x) => x.sessionId === id); if (r) latest.current.onRename?.(id, r.name); },
    complete: (id, next) => latest.current.setComplete(id, next),
  }), []);
  // The list's last ACTIONS_H px sit under the floating search + New session; this spacer lets the
  // last row scroll clear of them.
  const spacer = <div aria-hidden style={{ height: ACTIONS_H }} />;
  if (!rows) return spacer;
  return (
    <div className="pt-1">
      {/* Show complete and every other Resume filter (projects, tags, oldest first) are one tap away:
          Show complete here, the rest on Resume itself, which already fits a phone (2026-11-01). */}
      <div className="mx-3 mt-2 flex items-center gap-2">
        <SectionLabel className="flex-1 min-w-0">Previous sessions</SectionLabel>
        {/* The same words and switch as Resume's corner, so the two read as one control. */}
        <label className="shrink-0 flex items-center gap-1.5 text-xs text-fg-muted">Show complete<Toggle checked={showComplete} onChange={setShowComplete} aria-label="Show complete" /></label>
        {onAllChats && <Button variant="secondary" size="sm" onClick={onAllChats}>All filters</Button>}
      </div>
      {matching.length === 0 && <p className="mx-3 my-2 text-xs text-fg-muted">{q ? 'No past chats match.' : 'No past chats yet.'}</p>}
      {groups.map((g) => (
        <div key={g.label}>
          <div className="mx-3 mt-2 mb-0.5 text-xs text-fg-muted">{g.label}</div>
          <PhoneCardGroup look={PHONE_CARDS}>
            {g.rows.map((r) => <PastChatCard key={r.sessionId} row={r} tagsById={registry.byId} actions={actions} />)}
          </PhoneCardGroup>
        </div>
      ))}
      {hasMore && <div ref={sentinelRef} data-past-chats-sentinel className="h-px" aria-hidden />}
      {spacer}
    </div>
  );
}

/** One past chat, as the same card an open chat uses. Memoised with stable props (renderer-lists rule):
 *  a chunk arriving redraws only new cards. */
const PastChatCard = React.memo(function PastChatCard({ row: r, tagsById, actions }: { row: PastRow; tagsById: ReadonlyMap<string, TagRecord>; actions: PhoneCardActions }) {
  const brand = r.lastUsedModel ? resolveModelBrand(r.lastUsedModel.modelId, r.lastUsedModel.providerType) : null;
  const model: PhoneCardModel = {
    id: r.sessionId,
    name: r.name,
    folder: r.projectPath.replace(/\\/g, '/').split('/').pop() ?? '',
    model: r.lastUsedModel?.modelId.replace(/-\d{8}$/, ''),
    modelIcon: brand?.icon,
    modelColor: brand?.color,
    lastModified: r.lastModified,
    pinned: !!r.flags?.priority,
    tags: (r.tags ?? []).map((id) => tagsById.get(id)).filter((t): t is TagRecord => !!t),
    note: !!r.note,
    complete: !!r.flags?.complete,
  };
  return <PhoneSessionCard model={model} look={PHONE_CARDS} actions={actions} />;
});
