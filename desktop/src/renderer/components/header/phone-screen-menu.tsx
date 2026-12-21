// Phone menu alternative (youcoded-dev docs/archive/design/2026-11-04-narrow-screens/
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
import { useEscClose } from '../../hooks/use-esc-close';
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
// It is never retitled.
let closeMenu: (() => void) | null = null;
// WHY kept after the menu unmounts: Back from a past chat reopens the menu (reopenPhoneMenu), and by then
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
// Is the full-screen menu up? App tells the computer the chat underneath is not being read (card #232).
let phoneMenuOpen = false;
const menuOpenListeners = new Set<() => void>();
/** The session list says so while it is a phone's menu. */
export function setPhoneMenuOpen(open: boolean): void { if (phoneMenuOpen !== open) { phoneMenuOpen = open; menuOpenListeners.forEach((l) => l()); } }
export function usePhoneMenuOpen(): boolean {
  return useSyncExternalStore((l) => { menuOpenListeners.add(l); return () => { menuOpenListeners.delete(l); }; }, () => phoneMenuOpen, () => false);
}
/** Open the menu now if it is on screen, else as soon as it mounts. */
export function openPhoneMenuSoon(): void { if (openMenuDirect) openMenuDirect(); else openWhenMounted = true; }
/** Close the menu (a tab switch away from Sessions, phone-tabs.ts). The switch marks the page first, so it goes at once
 *  rather than sliding out over the screen that replaced it (usePhoneMenuLeaving). */
export function closePhoneMenuNow(): void { closeMenu?.(); }

/** Height of the floating search + New session block (8px + two 36px controls + a 6px gap). The
 *  list ends in a spacer of this height (ScreenMenuPrevious) so its last row can scroll clear. */
const ACTIONS_H = 86;
/** The same block while the search box is typed in: the box alone (8 above, 36 tall, 8 below). */
const SEARCH_ONLY_H = 52;

/** The menu's head is the shared popup header itself (Dialog.tsx's `dialog-header` classes at phone
 *  size, so Dialog.css draws the same tapered line under it): the Title heading at left, the ✕ at
 *  right. D-2 round 5 (Destin: "is this header styling/font/etc consistent with other menus?").
 *  Search and New session no longer sit under it: they float over the foot of the list (below). */
export function ScreenMenuTop({ onClose, onReopen, onNew, formOpen = false }: { onClose: () => void; onReopen: () => void; onNew?: () => void; formOpen?: boolean }) {
  const q = useScreenMenuQuery();
  const activeFilters = activeFilterCount(useMenuFilters());
  const [filterOpen, setFilterOpen] = useState(false);
  const [typing, setTyping] = useState(false);
  // WHY the button and the tab bar come back only once the keyboard is down (Destin, 2026-12-11: "when closing the
  // keyboard, new session and such flicker back near the top of the page breifly before returning to the correct
  // position"): they came back the moment the box lost focus, while the menu was still held up above the closing
  // keyboard, and then rode down with it. The wait ends when the keyboard's height reads 0, or after 0.7s.
  const typingEnd = useRef(0);
  const endTyping = () => {
    const turn = ++typingEnd.current; const t0 = performance.now();
    const kb = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--kb-offset')) || 0;
    const wait = () => {
      if (turn !== typingEnd.current) return; // focused again meanwhile
      if (kb() <= 0 || performance.now() - t0 > 700) setTyping(false); else requestAnimationFrame(wait);
    };
    // One frame first: the keyboard's height is still at its full value in the frame the focus leaves.
    requestAnimationFrame(wait);
  };
  useEffect(() => { if (formOpen) setFilterOpen(false); }, [formOpen]);
  useEffect(() => {
    closeMenu = onClose;
    reopenMenu = onReopen;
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
      {/* data-tab-push="stay": this block is left exactly as it is while the tab bar rises (PhoneTabBar): no fade, no
          move; the bar (drawn above it) slides over it. WHY not faded like the rest of the page (Destin, 2026-12-10:
          "the second i start to swipe up, the "search chats" box becomes fully transparent and loses its glass
          effect"): the fade is a mask, and a mask on a glass surface switches its blur off. WHY not moved up with
          the bar, as build 28 did (Destin, 2026-12-11: "i didnt ask you to make it move up. it should stay where it
          is & get covered while retaining transparency"). */}
      {/* WHY the box stands alone while it is typed in (Destin, 2026-12-11: "when i click into the search box to begin
          typing, i want the drawer and new session button to be hidden so the search box sits directly above the
          keyboard by itself"): the button is not drawn, the block is only as tall as the box, and the tab bar is
          hidden by the stylesheet (phone-density.css, [data-menu-searching]). Only the text field counts, not the
          filter button beside it. */}
      {!formOpen && <div data-tab-push="stay" data-menu-searching={typing ? '' : undefined} className="relative z-10 shrink-0 px-4 pt-2 flex flex-col gap-1.5"
        onFocus={(e) => { if (e.target instanceof HTMLInputElement) { typingEnd.current += 1; setTyping(true); } }}
        onBlur={(e) => { if (e.target instanceof HTMLInputElement) endTyping(); }}
        style={{ order: 1, marginTop: -(typing ? SEARCH_ONLY_H : ACTIONS_H), height: typing ? SEARCH_ONLY_H : ACTIONS_H }}>
        <SearchFilterPill value={q} onChange={setQuery} placeholder="Search chats" inputAriaLabel="Search chats"
          className="phone-menu-frost w-full" activeFilters={activeFilters} filterOpen={filterOpen}
          onToggleFilter={() => setFilterOpen((o) => !o)} filterLabel="Filters">
          {filterOpen && <MenuFilterPanel onClose={() => setFilterOpen(false)} />}
        </SearchFilterPill>
        {!typing && <Button variant="primary" size="md" className="w-full h-9 text-sm" onClick={onNew}>+ New session</Button>}
      </div>}
    </>
  );
}

export interface PlaceTile { key: string; label: string; icon: React.ReactNode; dot?: string | null; onOpen: () => void; current?: boolean }

/** One tile: the app's first-level card (D-2 round 5: "match our usual card styling"), a quarter of the row (Destin,
 *  2026-12-09: "sized so 4 of them always fit perfectly to the devices screen width side-by-side"). */
function Tile({ t, onTap }: { t: PlaceTile; onTap: () => void }) {
  return (
    <button
      type="button"
      onClick={onTap}
      aria-current={t.current ? 'page' : undefined}
      // justify-start: the icon keeps its place whether the name takes one line or two. The tab this screen IS rests in
      // the hover colour, so the bar says where you are (tabs bars do; the head's title says it too).
      className={`${CARD_LEVEL_1} coarse-roomy relative min-w-0 flex flex-col items-center justify-start gap-1 px-1 py-2.5 transition-colors ${t.current ? 'bg-inset text-fg' : 'text-fg-2 hover:text-fg hover:bg-inset'}`}
    >
      {/* The warning dot sits on the icon itself (D-2: "the red status dot should be on the gear icon itself"). */}
      <span className="relative shrink-0 [&_svg]:w-5 [&_svg]:h-5">
        {t.icon}
        {t.dot && <span className={`absolute -top-0.5 -right-1 w-2 h-2 rounded-full ${t.dot}`} />}
      </span>
      {/* WHY a two-line name takes no more room than a one-line one (Destin, 2026-12-10: "why do the bottom chips look
          bigger than the top chips? they should all be the same size (top chips)"): one long name made its whole row
          taller. Two 12px lines are 24px; the 4px pulled back above and below (-my-1) make that the one-line name's
          16px, so every tile is the top row's size and the icon does not move. */}
      {/* D-2 round 5 ("shrinking text and wrapping to two lines when name is too long. cant move icon"); 12px, two-line
          names 11px (2026-12-09, Destin: text "still feel[s] a bit too small for mobile"). */}
      <span className={`max-w-full text-center break-words ${t.label.length > 9 ? 'text-2xs leading-[12px] line-clamp-2 -my-1' : 'text-xs truncate'}`}>{t.label}</span>
    </button>
  );
}

/** How far (px) a finger must travel up or down before the bar takes it as a swipe, not a tap. */
const SWIPE_SLOP = 10;
/** The app's scroll fade size (scroll-mask.css): the page fades out over this much just above the raised bar. */
const PUSH_FADE = 40;
/** The phone pages' curve (globals.css --phone-page-ease, cubic-bezier(0.32, 0.72, 0, 1)), solved for the script-driven
 *  rise: x(t) is inverted by bisection, 12 steps (sub-pixel at these distances). */
function pageEase(p: number): number {
  const bz = (t: number, a: number, b: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  let lo = 0, hi = 1, t = p;
  for (let i = 0; i < 12; i++) { t = (lo + hi) / 2; if (bz(t, 0.32, 0) < p) lo = t; else hi = t; }
  return bz(t, 0.72, 1);
}

/** The page the bar rises over: the marked parts ([data-tab-push]) of the screen it sits on (the ☰ menu, a place, Games,
 *  Settings). Each part's bottom edge is read once per move, so its fade can sit exactly on the bar's top edge. */
interface PushPart { el: HTMLElement; bottom: number; /** A "stay" block's full height (0 for other parts). */ full: number }
function pushParts(from: HTMLElement | null): PushPart[] {
  const scope = from?.closest('.session-menu, .screen-view, [data-tab-scope]');
  if (!scope) return [];
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-tab-push]'))
    .filter((el) => !el.contains(from))
    // WHY every page fades above the bar, the Sessions list included (Destin, 2026-12-14, deck phone-page-surface round 2:
    // "all pages should have scroll fade above the drawer if the page slides under"). It was once left sharp where a glass
    // block floats over the page's foot (the ☰ menu's search box, 2026-12-11), because the box took its look from the chat
    // list behind it and the fade removed that list. Every phone page now has its own solid base and pre-blurred wallpaper
    // behind it (globals.css → "The phone page surface"), so the box keeps a backdrop and the fade can be the same everywhere.
    // `full`: the block's own height before the bar moved (a "stay" block is shortened while the bar covers it).
    .map((el) => {
      const r = el.getBoundingClientRect();
      const full = el.dataset.tabPush === 'stay' ? (Number(el.dataset.fullH) || el.offsetHeight) : 0;
      // A "stay" block may already be shortened (a second move while the bar is up): its resting bottom is its top plus its full height.
      return { el, bottom: full ? r.top + full : r.bottom, full };
    });
}

/** The phone's tab bar (ScreenMenuFooter builds the tiles): four tabs with a handle above them, and under them a second
 *  row, Games and the pinned pages, kept out of sight below the screen's edge. A swipe up (or a tap on the handle) slides
 *  the whole bar up so the tabs rise and that row comes into view beneath them (Destin, 2026-12-10: "the 4 visible cards
 *  would slide up and reveal the additional buttons/cards below them"). It follows the finger and settles up or down on
 *  release (past half, or a flick); a swipe down, a tap outside, Back or Escape lowers it.
 *  WHY the bar rises OVER the page, which stays still (Destin, later on 2026-12-10, after using the first version that
 *  pushed the page up under its header: "the whole page moves up with fade at the top. i think the drawer should just
 *  slide up over the page with scroll fade at the bottom (above drawer, over page)"): the page is not moved; the part
 *  the bar now covers is hidden and the page fades out over the app's usual 40px just above the bar. One script moves
 *  the bar and that fade, frame by frame, so they never drift apart. */
export function PhoneTabBar({ tabs, more, moreDot }: { tabs: PlaceTile[]; more: PlaceTile[]; moreDot?: string | null }) {
  const [open, setOpen] = useState(false);
  useEscClose(open, () => setOpen(false));
  const lift = useRef<HTMLDivElement>(null);
  const moreRow = useRef<HTMLDivElement>(null);
  // y: where the bar is now (0 = down, -h = up). parts: the page it rises over, read at the start of each move.
  const pos = useRef({ y: 0, parts: [] as PushPart[], barTop: 0, h: 0, raf: 0, target: 0 as number | null, guard: 0 });
  // Writes one frame: the bar's offset, and the page's fade just above the bar's new top edge.
  // performance rule 6: transform and mask only (no layout), straight to the elements, no React render per frame.
  const paint = useCallback((y: number) => {
    const p = pos.current; p.y = y;
    const el = lift.current;
    if (el) el.style.transform = y ? `translateY(${y}px)` : '';
    const L = -y;
    for (const { el: part, bottom, full } of p.parts) {
      if (part.dataset.tabPush === 'stay') {
        // WHY the block is made SHORTER from the bottom, not masked or clipped (seen on Destin's iPhone over the
        // cable, 2026-12-11, after he said of yet another fix "the search box is still going full invisible when i
        // pull the drawer up"): on an iPhone a mask or a clip-path on a glass surface, OR on anything around it,
        // switches its blur off (tried there: the block, the pill, and the glass layer itself). A plain
        // overflow edge does not. The bottom margin gives back the height taken, so nothing else moves.
        // WHY also shrunk with the rise (Destin, 2026-12-14, build 28: "you still havent fixed the fade above the drawer in the
        // sessions tab"): the bar rises 70px but the block is 86px tall, so its top 16px stayed above the bar as a hard-edged
        // dark sliver at the list's foot, which read as a cut next to every other page's soft fade. It now also closes
        // from the bottom in step with the bar, to nothing when the bar is all the way up. Still no mask (blur stays on).
        const hidden = Math.max(0, Math.min(full, Math.max(bottom - (p.barTop - L), p.h ? full * Math.min(1, L / p.h) : 0)));
        if (L && hidden > 0) {
          part.dataset.fullH = String(full);
          part.style.overflow = 'hidden'; part.style.height = `${full - hidden}px`; part.style.marginBottom = `${hidden}px`;
        } else if (part.dataset.fullH) {
          part.style.overflow = ''; part.style.height = `${full}px`; part.style.marginBottom = ''; delete part.dataset.fullH;
        }
        continue;
      }
      // The page stays where it is. What the raised bar now covers is hidden (from the part's own bottom edge up to
      // the bar's new top), and the page fades out over the PUSH_FADE px above that (less while the bar has risen
      // less than that, so the fade grows from nothing).
      const cut = bottom - (p.barTop - L);
      const mask = L && cut > 0 ? `linear-gradient(to top, transparent ${cut}px, #000 ${cut + Math.min(PUSH_FADE, L)}px)` : '';
      part.style.maskImage = mask;
      part.style.webkitMaskImage = mask;
    }
  }, []);
  const startMove = useCallback(() => {
    const p = pos.current;
    if (p.raf) { cancelAnimationFrame(p.raf); p.raf = 0; }
    p.parts = pushParts(lift.current);
    p.h = moreRow.current?.offsetHeight ?? 0;
    // Where the bar's top edge is when it is down (its current rise taken back out).
    p.barTop = (lift.current?.getBoundingClientRect().top ?? 0) - p.y;
  }, []);
  // Settles the bar (and the page) at up or down on the phone pages' curve and speed; reduced motion jumps.
  const settle = useCallback((up: boolean) => {
    const p = pos.current;
    const h = moreRow.current?.offsetHeight ?? 0;
    const to = up ? -h : 0;
    if (p.target === to && p.raf) return;
    startMove();
    p.target = to;
    const from = p.y;
    // WHY: the screen's room above the bar. The raised bar covers the page's foot, so a scrolling page (the New session
    // form: its Create button sat under the bar) reads this to pad its end by the same amount and stay reachable.
    // Set straight to the END state so it never waits on animation frames.
    lift.current?.closest<HTMLElement>('.session-menu, .screen-view, [data-tab-scope]')?.style.setProperty('--tab-raise', `${-to}px`);
    const ms = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 300;
    if (!ms || from === to) { paint(to); p.target = null; return; }
    // WHY a timer beside the frames (iPhone sweep, Minimalist layout): WebKit under heavy blur can starve
    // requestAnimationFrame, so the handle flipped but the bar never rose. If the animation has not finished shortly
    // after it should have, jump to the end state; when frames do run this never fires.
    window.clearTimeout(p.guard);
    p.guard = window.setTimeout(() => {
      if (p.target === to) { if (p.raf) cancelAnimationFrame(p.raf); p.raf = 0; paint(to); p.target = null; }
    }, ms + 150);
    const t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      paint(from + (to - from) * pageEase(k));
      if (k < 1) p.raf = requestAnimationFrame(step); else { p.raf = 0; p.target = null; window.clearTimeout(p.guard); }
    };
    p.raf = requestAnimationFrame(step);
  }, [paint, startMove]);
  useEffect(() => { settle(open); }, [open, settle]);
  // A row that changes height while raised (a pinned page added, a long name wrapping) re-settles at the new height.
  useEffect(() => {
    const row = moreRow.current;
    if (!row) return;
    const ro = new ResizeObserver(() => { if (pos.current.y) settle(true); });
    ro.observe(row);
    return () => ro.disconnect();
  }, [settle]);
  // Leaving (a tab switch, the screen closing) puts the page back where it was.
  useEffect(() => () => { const p = pos.current; if (p.raf) cancelAnimationFrame(p.raf); p.raf = 0; window.clearTimeout(p.guard); paint(0); }, [paint]);
  const g = useRef<{ id: number; x0: number; y0: number; on: boolean; base: number; h: number; y: number; vy: number; t: number; raf: number } | null>(null);
  const swallow = useRef(false);
  const onPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (!e.isPrimary || !moreRow.current) return;
    const h = moreRow.current.offsetHeight || 1;
    g.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, on: false, base: 0, h, y: 0, vy: 0, t: e.timeStamp, raf: 0 };
  }, []);
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const s = g.current;
    if (!s || e.pointerId !== s.id) return;
    const dy = e.clientY - s.y0;
    if (!s.on) {
      if (Math.abs(dy) < SWIPE_SLOP && Math.abs(e.clientX - s.x0) < SWIPE_SLOP) return;
      // Mostly sideways is not the bar's: in the menu that is the swipe that closes it (usePhoneMenuSwipe).
      if (Math.abs(e.clientX - s.x0) >= Math.abs(dy)) { g.current = null; return; }
      s.on = true; s.y0 = e.clientY;
      try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* benign: throws only when the pointer already ended; the drag still follows the moves it gets */ }
      // The drag picks the bar up wherever it is (mid-settle included).
      startMove(); pos.current.target = null;
      s.base = pos.current.y; s.y = s.base;
    }
    const next = Math.max(-s.h, Math.min(0, s.base + e.clientY - s.y0));
    const dt = Math.max(1, e.timeStamp - s.t);
    s.vy = (next - s.y) / dt;
    s.y = next; s.t = e.timeStamp;
    if (!s.raf) s.raf = requestAnimationFrame(() => { s.raf = 0; paint(s.y); });
  }, [paint, startMove]);
  const onPointerEnd = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const s = g.current;
    if (!s || e.pointerId !== s.id) return;
    g.current = null;
    if (!s.on) return;
    // The tap that ends a swipe must not also press the tile under the finger.
    swallow.current = true;
    window.setTimeout(() => { swallow.current = false; }, 0);
    if (s.raf) { cancelAnimationFrame(s.raf); s.raf = 0; }
    paint(s.y);
    const shouldOpen = e.type === 'pointerup' ? (s.vy < -0.4 || (s.vy <= 0.4 && s.y < -s.h / 2)) : s.base !== 0;
    // settle() directly too: when the state does not change (a half swipe that springs back) no effect would run.
    settle(shouldOpen);
    setOpen(shouldOpen);
  }, [paint, settle]);
  const onClickCapture = useCallback((e: React.MouseEvent) => {
    if (swallow.current) { e.preventDefault(); e.stopPropagation(); swallow.current = false; }
  }, []);
  const drag = { onPointerDown, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd, onClickCapture };
  const tap = (t: PlaceTile) => () => { setOpen(false); if (!t.current || t.key.startsWith('page:')) t.onOpen(); };
  return (
    // order 1: after the menu's list and its floating search (also order 1, earlier in the page). z-20: the raised bar
    // goes over that search block. touch-action none: nothing here scrolls, and a vertical finger is the bar's.
    // phone-tab-bar clips what is below its own bottom edge (the hidden row) but not what rises above its top.
    <div className="phone-tab-bar relative z-20 shrink-0 pb-3" style={{ order: 1, touchAction: 'none' }} {...drag}>
      {/* A tap anywhere outside lowers the raised bar, as outside any popover. */}
      {open && <div aria-hidden className="fixed inset-0" onClick={() => setOpen(false)} />}
      <div ref={lift} className="relative pt-2 flex flex-col">
        {/* D-2 round 5: the tapered line above the tiles, 16px in from either side; it rises with them. */}
        <div className="tapered-rule" />
        {/* The handle: the grip, and a button for those who tap. A challenge shows on it while the row is hidden. */}
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={open ? 'Hide games and pinned pages' : 'Show games and pinned pages'}
          className="relative self-stretch h-5 flex items-center justify-center">
          <span className="block w-9 h-1 rounded-full bg-edge" />
          {moreDot && !open && <span className={`absolute top-1 left-1/2 ml-6 w-2 h-2 rounded-full ${moreDot}`} />}
        </button>
        <div role="group" aria-label="Places" className="grid grid-cols-4 gap-2 px-4">
          {tabs.map((t) => <Tile key={t.key} t={t} onTap={tap(t)} />)}
        </div>
        {/* The hidden row, just under the tabs and below the bar's edge until the bar rises. pt-3 matches the bar's own
            pb-3, so not a sliver of it shows while down, and raised it ends the same 12px above the bottom. */}
        <div ref={moreRow} inert={!open} aria-hidden={!open || undefined} role="group" aria-label="Games and pinned pages"
          className="absolute inset-x-0 top-full px-4 pt-3 grid grid-cols-4 gap-2">
          {more.map((t) => <Tile key={t.key} t={t} onTap={tap(t)} />)}
        </div>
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
function shortModelName(id: string | undefined, provider?: string): string | undefined {
  if (!id) return undefined;
  // WHY the row's own provider wins: an Antigravity row has no model line of its own yet (slice 3), and must not be labelled by guessing from the id.
  if (provider === 'antigravity') return undefined;
  // Older rows carry no provider: the id says which kind (a Claude alias is Claude Code's, anything else a native model).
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
    model: shortModelName(r.lastUsedModel?.modelId, r.provider),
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
