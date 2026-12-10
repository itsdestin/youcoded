// Phone menu alternative (youcoded-dev docs/active/design/2026-11-04-narrow-screens/
// phone-menu.json, 2026-11-28). Destin: "the session selection/creation menu becomes a
// full-screen display ... work more like the traditional gpt/claude/gemini apps that just
// show all prior sessions in a grouped 'Previous Sessions' section under the 'Active
// Sessions'". Built as THE phone layout on 2026-12-06 (hooks/use-phone-layout.ts).
//
// WHY its own file: SessionStrip.tsx is already very long, so the strip only PLACES
// these pieces (the top, the past chats and the search filter); everything else is here.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, CloseButton, SearchFilterPill, SectionLabel, Select, Toggle } from '../ui';
import type { TagRecord } from '../../../shared/tags';
import type { PortableModelRef } from '../../../shared/types';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import { resolveModelBrand } from '../provider-brand';
import { sessionRuntimeLabel } from './session-runtime-label';
import { claudeAliasForModelId } from '../../../shared/model-ids';
import { PhoneSessionCard, PhoneCardGroup, type PhoneCardActions, type PhoneCardModel } from './phone-session-card';
import { CARD_LEVEL_1 } from '../ui/cardLevels';
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';
import { useBackReturn, useEscClose } from '../../hooks/use-esc-close';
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

// ── The past chats' filters ────────────────────────────────────────────────
// WHY in the search box (Destin, 2026-12-09: "the filters and show complete toggle in the session page should
// probably be inside the search chats bar in the same way the desktop resume browser has them. and no 'all filters'
// button in that page"): Resume on a phone docks its filters in the search box's sliders button; the menu now does the
// same, instead of a Show complete switch and an "All filters" button that left for the Resume page. Same tiny store as
// the query: the box (which opens the panel) and the past-chat list (which applies it) are the only readers.
interface MenuFilters { showComplete: boolean; project: string; tag: string; oldestFirst: boolean }
const NO_FILTERS: MenuFilters = { showComplete: false, project: '', tag: '', oldestFirst: false };
let filters = NO_FILTERS;
function setFilters(f: MenuFilters) { filters = f; listeners.forEach((l) => l()); }
function useMenuFilters(): MenuFilters { return useSyncExternalStore(subscribe, () => filters, () => NO_FILTERS); }
/** What the panel can offer, published by the past-chat list once it has its rows. */
interface Facets { projects: { path: string; name: string }[]; tagIds: string[] }
const NO_FACETS: Facets = { projects: [], tagIds: [] };
let facets = NO_FACETS;
function setFacets(f: Facets) { facets = f; listeners.forEach((l) => l()); }
function useFacets(): Facets { return useSyncExternalStore(subscribe, () => facets, () => NO_FACETS); }
/** Each filter away from the default list counts once, as Resume's badge does. */
const activeFilterCount = (f: MenuFilters) => +f.showComplete + +!!f.project + +!!f.tag + +f.oldestFirst;

/** The filter panel: opens upward from the search box, inside the menu. Every choice is a dropdown, as Destin asked of
 *  Resume's (deck round 2, S-9: "project/tags should be dropdowns"), except Show complete, the same switch as Resume's. */
function MenuFilterPanel({ onClose }: { onClose: () => void }) {
  useEscClose(true, onClose);
  const f = useMenuFilters();
  const { projects, tagIds } = useFacets();
  const registry = useTagRegistry();
  const set = (patch: Partial<MenuFilters>) => setFilters({ ...f, ...patch });
  const row = 'flex items-center justify-between gap-3 min-h-9';
  return (
    <>
      {/* A tap anywhere else closes it, as outside any popover. */}
      <div aria-hidden className="fixed inset-0" onClick={onClose} />
      <div role="dialog" aria-label="Filters" className="layer-surface absolute left-0 right-0 bottom-full mb-2 p-3 flex flex-col gap-2">
        <div className="flex items-center justify-between min-h-7">
          <span className="text-base font-semibold text-fg">Filters</span>
          {activeFilterCount(f) > 0 && <Button variant="ghost" size="sm" onClick={() => setFilters(NO_FILTERS)}>Clear</Button>}
        </div>
        <label className={`${row} text-sm text-fg-2`}>Show complete<Toggle checked={f.showComplete} onChange={(v) => set({ showComplete: v })} aria-label="Show complete" /></label>
        {projects.length > 1 && <div className={`${row} text-sm text-fg-2`}>Project
          <Select escapeHost className="w-44" aria-label="Project" value={f.project} onChange={(v) => set({ project: v })}
            options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.path, label: p.name }))]} /></div>}
        {tagIds.length > 0 && <div className={`${row} text-sm text-fg-2`}>Tag
          <Select escapeHost className="w-44" aria-label="Tag" value={f.tag} onChange={(v) => set({ tag: v })}
            options={[{ value: '', label: 'All tags' }, ...tagIds.map((id) => ({ value: id, label: registry.byId.get(id)?.label ?? id }))]} /></div>}
        <div className={`${row} text-sm text-fg-2`}>Order
          <Select escapeHost className="w-44" aria-label="Order" value={f.oldestFirst ? 'old' : 'new'} onChange={(v) => set({ oldestFirst: v === 'old' })}
            options={[{ value: 'new', label: 'Most recent' }, { value: 'old', label: 'Oldest first' }]} /></div>
      </div>
    </>
  );
}
/** True when a chat's name matches what is typed (case ignored; empty matches all). */
export function matchesScreenQuery(name: string, q: string): boolean {
  return !q || name.toLowerCase().includes(q.trim().toLowerCase());
}

// ── Leaving the menu for a place ───────────────────────────────────────────
// D-2 round 5 (Destin: replace "Chats" with "Youcoded"): the menu is the app's home, so it is named for it.
// It is never retitled (see leaveMenuTo).
let closeMenu: (() => void) | null = null;
// WHY kept after the menu unmounts: Back from a place reopens the menu (useBackReturn), and by then
// the menu, and its close function above, are gone.
let reopenMenu: (() => void) | null = null;
/** Back from a past chat's tab returns to the menu it was opened from (App). */
// WHY a plain opener too: a past chat the phone opened by itself at start (App, open-on-last-chat) never came from the
// menu, so there is no reopen to call yet; Back there still has to bring the menu up. Set by the session list.
let openMenuDirect: (() => void) | null = null;
// WHY a pending ask: closing the last chat takes the whole top bar (and the menu in it) away until the next chat is on
// screen, so "keep the menu open" (deck Q-6) has to wait for the new bar to mount and open it.
let openWhenMounted = false;
/** The session list registers its opener while mounted; a waiting ask opens it at once. Returns the cleanup. */
export function registerPhoneMenuOpener(open: () => void): () => void {
  openMenuDirect = open;
  if (openWhenMounted) { openWhenMounted = false; open(); }
  return () => { if (openMenuDirect === open) openMenuDirect = null; };
}
export function reopenPhoneMenu(): void { (reopenMenu ?? openMenuDirect)?.(); }
/** Open the menu now if it is on screen, else as soon as it mounts. */
export function openPhoneMenuSoon(): void { if (openMenuDirect) openMenuDirect(); else openWhenMounted = true; }
let forgetReturn: (() => void) | null = null;
let pushTimer: number | undefined;
// WHY a push, no fade, no retitle (Destin, 2026-12-07: "the settings/pages/etc buttons and fade between pages is very
// odd"; 2026-12-09: Settings "feels like it just links into the desktop settings slide"). The place opens, then the
// menu closes: the menu slides out to the left while the place slides in from the right at the same speed, so the two
// move as one strip of pages (globals.css → "Phone pages"). Settings moves itself (its panel's phone transition); a
// screen (Projects, Pages, a pinned page) moves for the one push this attribute marks. Back slides the menu back in
// from the left as the place leaves to the right.
function leaveMenuTo(open: () => void, backReturn: (reopen: () => void) => () => void) {
  forgetReturn = backReturn(() => reopenMenu?.());
  const root = document.documentElement;
  root.setAttribute('data-phone-push', '');
  window.clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => root.removeAttribute('data-phone-push'), 400);
  open();
  closeMenu?.();
}

/** Height of the floating search + New session block (8px + two 36px controls + a 6px gap). The
 *  list ends in a spacer of this height (ScreenMenuPrevious) so its last row can scroll clear. */
const ACTIONS_H = 86;

/** The menu's head is the shared popup header itself (Dialog.tsx's `dialog-header` classes at phone
 *  size, so Dialog.css draws the same tapered line under it): the Title heading at left, the ✕ at
 *  right. D-2 round 5 (Destin: "is this header styling/font/etc consistent with other menus?").
 *  Search and New session no longer sit under it: they float over the foot of the list (below). */
export function ScreenMenuTop({ onClose, onReopen, onNew, formOpen = false }: { onClose: () => void; onReopen: () => void; onNew?: () => void; formOpen?: boolean }) {
  const q = useScreenMenuQuery();
  const activeFilters = activeFilterCount(useMenuFilters());
  const [filterOpen, setFilterOpen] = useState(false);
  useEffect(() => { if (formOpen) setFilterOpen(false); }, [formOpen]);
  useEffect(() => {
    closeMenu = onClose;
    reopenMenu = onReopen;
    // The menu is open again (by Back or the ☰): the way back from the last place is spent.
    forgetReturn?.(); forgetReturn = null;
    // A fresh search, and the default list, each time the menu opens.
    return () => { setQuery(''); setFilters(NO_FILTERS); closeMenu = null; };
  }, [onClose, onReopen]);
  return (
    <>
      <div className="dialog-header flex items-center justify-between gap-2 shrink-0 min-h-12 px-3 py-2" style={{ order: -2 }}>
        {/* WHY the logo, not a heading (Destin, 2026-12-07: "\"youcoded\" at the top should be in brand
            styling … theme-derived gradient, kinda like the different color variants on our site"). */}
        {/* text-2xl (Destin on the deck, 2026-12-07: "youcoded in the top looks disproportionately smalle compared to
            other menus"): at 20px the lowercase word stood shorter than the capitalised titles of the app's other
            menus; at 24px its small letters match their capitals. */}
        <h2 className="text-base font-semibold text-fg truncate"><ThemeWordmark className="text-2xl" /></h2>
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
      {/* 2026-12-09 (Destin: buttons "still feel a bit too small for mobile"): both are 36px, up from 30px, the
          height the app's other phone fields use; still one size, as he asked on round 6. The box is the shared search
          pill with its filters docked inside (MenuFilterPanel). */}
      {!formOpen && <div className="relative z-10 shrink-0 px-4 pt-2 flex flex-col gap-1.5" style={{ order: 1, marginTop: -ACTIONS_H, height: ACTIONS_H }}>
        <SearchFilterPill value={q} onChange={setQuery} placeholder="Search chats" inputAriaLabel="Search chats"
          className="phone-menu-frost w-full" activeFilters={activeFilters} filterOpen={filterOpen}
          onToggleFilter={() => setFilterOpen((o) => !o)} filterLabel="Filters">
          {filterOpen && <MenuFilterPanel onClose={() => setFilterOpen(false)} />}
        </SearchFilterPill>
        <Button variant="primary" size="md" className="w-full h-9 text-sm" onClick={onNew}>+ New session</Button>
      </div>}
    </>
  );
}

/** active: the place on screen behind the tiles (the phone places' foot reuses this row); lit, as the header's place
 *  buttons are lit for the screen you are in. */
export interface PlaceTile { key: string; label: string; icon: React.ReactNode; dot?: string | null; active?: boolean; onOpen: () => void }

/** D-2 (Destin: "settings appear as a normal icon next to projects/pages/etc. and keep pinnable
 *  pages in the list as their own icons"): one row of boxed tiles at the foot of the menu —
 *  Projects, Pages, Games, each pinned page, then Settings. It scrolls sideways under the app's
 *  edge fade when it does not fit (design guide: a row never wraps at phone width). The tapered
 *  line above it is drawn by the session list (SessionStrip), as popups draw theirs. */
export function ScreenMenuPlaces({ tiles }: { tiles: PlaceTile[] }) {
  const backReturn = useBackReturn();
  const row = useRef<HTMLDivElement>(null);
  // Settings is the LAST tile (Destin: "setting should be at the righthand side"); with several
  // pinned pages it starts off-screen, so when it carries a warning the row opens scrolled to
  // its end and the dot is in view. Once per opening: it never moves under the reader's thumb.
  // WHY exactly the round-6 tiles again (Destin, 2026-12-07: "i didnt ask you to change these buttons"):
  // the shared-width dock and the Settings box that the deck options tried are gone.
  const lastDot = !!tiles[tiles.length - 1]?.dot;
  // Under a place (the phone places' foot reuses this row) the lit tile of the place on screen comes into view first:
  // with the warning rule alone the row opened at its end and the place you are in was scrolled out of sight.
  const activeIdx = tiles.findIndex((t) => t.active);
  useEffect(() => {
    const el = row.current; if (!el) return;
    // Only as far as needed: a lit tile already in the first four leaves the row at its start (Projects, Pages and Games
    // stay in view together); a later one (a pinned page) brings that tile in at the right edge.
    if (activeIdx >= 0) {
      const tile = el.children[activeIdx] as HTMLElement | undefined;
      if (tile) { const over = tile.getBoundingClientRect().right - el.getBoundingClientRect().right + 16; el.scrollLeft = Math.max(0, over); }
    }
    else if (lastDot) el.scrollLeft = el.scrollWidth;
  }, [activeIdx]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    // D-2 round 5: the tapered line sits here, above the tiles, 8px either side.
    <div className="shrink-0 pt-2 pb-3 flex flex-col gap-2" style={{ order: 1 }}>
      <div className="tapered-rule" />
      <div ref={row} role="group" aria-label="Places" className="scroll-mask-x scroll-mask--chips flex gap-2 overflow-x-auto px-4 scroll-px-4 snap-x snap-mandatory scrollbar-none">
        {tiles.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => leaveMenuTo(t.onOpen, backReturn)}
            aria-current={t.active ? 'page' : undefined}
            // WHY a quarter of the row (Destin, 2026-12-09: "should be sized so 4 of them always fit perfectly to the devices
            // screen width side-by-side"): a fixed 72px tile left a different gap or a half tile at every phone width. Each
            // tile is now a quarter of the row less its share of the three 8px gaps (gap-2); more than four still scroll,
            // snapping to whole tiles (snap-start) so a stop never leaves a sliver of one at the edge.
            style={{ width: 'calc((100% - 1.5rem) / 4)' }}
            // CARD_LEVEL_1: the app's first-level card (D-2 round 5: "match our usual card styling").
            // justify-start: the icon keeps its place whether the name takes one line or two.
            className={`${CARD_LEVEL_1} coarse-roomy relative shrink-0 snap-start flex flex-col items-center justify-start gap-1 px-1 py-2.5 ${t.active ? 'text-accent ring-1 ring-accent' : 'text-fg-2 hover:text-fg'} hover:bg-inset transition-colors`}
          >
            {/* The warning dot sits on the icon itself (D-2: "the red status dot should be on the gear icon itself"). */}
            <span className="relative shrink-0 [&_svg]:w-5 [&_svg]:h-5">
              {t.icon}
              {t.dot && <span className={`absolute -top-0.5 -right-1 w-2 h-2 rounded-full ${t.dot}`} />}
            </span>
            {/* D-2 round 5 ("shrinking text and wrapping to two lines when name is too long. cant move icon"). */}
            {/* One step up (12px, two-line names 11px; 2026-12-09, Destin: text "still feel[s] a bit too small for mobile"). */}
            <span className={`max-w-full text-center break-words ${t.label.length > 9 ? 'text-2xs leading-tight line-clamp-2' : 'text-xs truncate'}`}>{t.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// projectSlug and provider: the reader and the restart need them (state/past-chat-reader.ts).
// flags/tags/note/lastUsedModel: the card shows them (session.browse already sends them, as Resume's cards read).
interface PastRow {
  sessionId: string; name: string; projectSlug: string; projectPath: string; lastModified: number; provider?: string;
  flags?: { complete?: boolean; priority?: boolean }; tags?: string[]; note?: string;
  lastUsedModel?: PortableModelRef;
}

/** Every past chat not open now, newest first, filtered by the search box.
 *  Drawn INSIDE the session list's scroller so open and past chats scroll as one list.
 *  Fetched once per opening from the list the Resume page reads (session.browse, which already leaves
 *  out open chats).
 *  WHY useChunkedReveal (code review F6, 2026-12-07; renderer-lists rule): someone with 1,600 past chats
 *  must not get 1,600 rows built when the menu opens. 50 are drawn, more as the list nears its end. */
export function ScreenMenuPrevious({ openIds, onOpen, onDetails }: {
  openIds: ReadonlySet<string>; onOpen: (row: PastRow) => void;
  onDetails?: (id: string, name: string) => void;
}) {
  const [rows, setRows] = useState<PastRow[] | null>(null);
  // WHY complete chats hidden by default (walkthrough W-2, Destin: "what about the hidden complete session rows and the
  // \"show complete\" options"): as in Resume, a chat marked complete leaves the list until Show complete is on.
  const f = useMenuFilters();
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
  // The panel offers only projects and tags these chats actually have.
  useEffect(() => {
    if (!rows) return;
    const projects = new Map<string, string>();
    const tags = new Set<string>();
    for (const r of rows) {
      if (r.projectPath) projects.set(r.projectPath, r.projectPath.replace(/\\/g, '/').split('/').pop() || r.projectPath);
      for (const t of r.tags ?? []) tags.add(t);
    }
    setFacets({ projects: [...projects].map(([path, name]) => ({ path, name })).sort((a, b) => a.name.localeCompare(b.name)), tagIds: [...tags] });
  }, [rows]);
  const matching = useMemo(() => {
    const out = (rows ?? []).filter((x) => (f.showComplete || !x.flags?.complete)
      && (!f.project || x.projectPath === f.project)
      && (!f.tag || !!x.tags?.includes(f.tag))
      && matchesScreenQuery(x.name, q));
    return f.oldestFirst ? out.reverse() : out;
  }, [rows, q, f]);
  // Root null = the viewport: the observer still sees the session list's own scroller clip the sentinel.
  const root = useRef<HTMLElement | null>(null);
  const { visible, hasMore, sentinelRef } = useChunkedReveal(matching, { resetKey: `${q}|${f.showComplete}|${f.project}|${f.tag}|${f.oldestFirst}`, rootRef: root });
  // One stable actions object for every memoised card; the handlers read the latest props through a ref.
  const latest = useRef({ rows, onOpen, onDetails });
  latest.current = { rows, onOpen, onDetails };
  const actions = useMemo<PhoneCardActions>(() => ({
    open: (id) => { const r = latest.current.rows?.find((x) => x.sessionId === id); if (r) latest.current.onOpen(r); },
    details: (id) => { const r = latest.current.rows?.find((x) => x.sessionId === id); if (r) latest.current.onDetails?.(id, r.name); },
  }), []);
  // The list's last ACTIONS_H px sit under the floating search + New session; this spacer lets the
  // last row scroll clear of them.
  const spacer = <div aria-hidden style={{ height: ACTIONS_H }} />;
  if (!rows) return spacer;
  return (
    <div className="pt-1">
      {/* Its filters live in the search box (MenuFilterPanel). */}
      <SectionLabel className="mx-3 mt-2">Previous sessions</SectionLabel>
      {matching.length === 0 && <p className="mx-3 my-2 text-sm-tight text-fg-muted">{q || activeFilterCount(f) > 0 ? 'No past chats match.' : 'No past chats yet.'}</p>}
      {/* WHY no day headings (Destin, 2026-12-09: "we should also remove the today/date labels in previous sessions.
          each resume card has its own x days ago, which is sufficient"). One group, newest first. */}
      {visible.length > 0 && (
        <PhoneCardGroup>
          {visible.map((r) => <PastChatCard key={r.sessionId} row={r} tagsById={registry.byId} actions={actions} />)}
        </PhoneCardGroup>
      )}
      {hasMore && <div ref={sentinelRef} data-past-chats-sentinel className="h-px" aria-hidden />}
      {spacer}
    </div>
  );
}

/** One past chat, as the same card an open chat uses. Memoised with stable props (renderer-lists rule):
 *  a chunk arriving redraws only new cards. */
function shortModelName(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const rt = sessionRuntimeLabel({ provider: claudeAliasForModelId(id) ? 'claude' : 'native', model: id });
  return rt.model ?? id.replace(/-\d{8}$/, '');
}

const PastChatCard = React.memo(function PastChatCard({ row: r, tagsById, actions }: { row: PastRow; tagsById: ReadonlyMap<string, TagRecord>; actions: PhoneCardActions }) {
  const brand = r.lastUsedModel ? resolveModelBrand(r.lastUsedModel.modelId, r.lastUsedModel.providerType) : null;
  const model: PhoneCardModel = {
    id: r.sessionId,
    name: r.name,
    folder: r.projectPath.replace(/\\/g, '/').split('/').pop() ?? '',
    // WHY the short name (Destin, 2026-12-09: "active sessions show shortened model names, while resume browser sessions
    // show a full stub. we should just use the shortened names where possible"): the same helper the open chats' cards
    // use ("Sonnet", "DeepSeek R1"). The raw id stays only for a model it has no short name for.
    model: shortModelName(r.lastUsedModel?.modelId),
    modelIcon: brand?.icon,
    modelColor: brand?.color,
    lastModified: r.lastModified,
    pinned: !!r.flags?.priority,
    tags: (r.tags ?? []).map((id) => tagsById.get(id)).filter((t): t is TagRecord => !!t),
    note: !!r.note,
    complete: !!r.flags?.complete,
  };
  return <PhoneSessionCard model={model} actions={actions} />;
});
