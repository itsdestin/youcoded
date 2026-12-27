// The phone layout's session menu (hooks/use-phone-layout.ts): a full screen with Active and Previous
// sessions. SessionStrip only places these pieces (the top, the past chats, the search filter).
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, CloseButton, EmptyState, ErrorState, SearchFilterPill, SectionLabel, Select, Toggle } from '../ui';
import type { TagRecord } from '../../../shared/tags';
import type { PortableModelRef } from '../../../shared/types';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import { resolveModelBrand } from '../provider-brand';
import { sessionRuntimeLabel } from './session-runtime-label';
import { claudeAliasForModelId } from '../../../shared/model-ids';
import { COPY } from '../../../shared/chatsearch-refs';
import { PhoneSessionCard, PhoneCardGroup, type PhoneCardActions, type PhoneCardModel } from './phone-session-card';
import { CARD_LEVEL_1 } from '../ui/cardLevels';
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';
import { useEscClose } from '../../hooks/use-esc-close';
import { ThemeWordmark } from '../brand/theme-wordmark';
import UpdateCount from '../marketplace/UpdateCount';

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
// Docked in the search box, as in Resume on a phone. A tiny store like the query: the box (opens the
// panel) and the past-chat list (applies it) are the only readers.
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

/** The filter panel: opens upward from the search box, inside the menu. */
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
// The menu is the app's home, headed with the app's logo and never retitled.
let closeMenu: (() => void) | null = null;
// WHY kept after the menu unmounts: Back from a past chat reopens the menu (reopenPhoneMenu), and by then
// the menu, and its close function above, are gone.
let reopenMenu: (() => void) | null = null;
/** Back from a past chat's tab returns to the menu it was opened from (App). */
// WHY a plain opener too: a past chat the phone opened by itself at start (App, open-on-last-chat) never came from the
// menu, so there is no reopen to call yet; Back there still has to bring the menu up. Set by the session list.
let openMenuDirect: (() => void) | null = null;
// WHY a pending ask: closing the last chat takes the whole top bar (and the menu in it) away until the next chat is on
// screen, so "keep the menu open" has to wait for the new bar to mount and open it.
let openWhenMounted = false;
/** The session list registers its opener while mounted; a waiting ask opens it at once. Returns the cleanup. */
export function registerPhoneMenuOpener(open: () => void): () => void {
  openMenuDirect = open;
  if (openWhenMounted) { openWhenMounted = false; open(); }
  return () => { if (openMenuDirect === open) openMenuDirect = null; };
}
export function reopenPhoneMenu(): void { (reopenMenu ?? openMenuDirect)?.(); }
// Is the full-screen menu up? App tells the computer the chat underneath is not being read.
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
 *  right.
 *  Search and New session float over the foot of the list (below). */
export function ScreenMenuTop({ onClose, onReopen, onNew, formOpen = false }: { onClose: () => void; onReopen: () => void; onNew?: () => void; formOpen?: boolean }) {
  const q = useScreenMenuQuery();
  const activeFilters = activeFilterCount(useMenuFilters());
  const [filterOpen, setFilterOpen] = useState(false);
  const [typing, setTyping] = useState(false);
  // The button and tab bar come back only once the keyboard is down (its height reads 0, or 0.7s), else
  // they appear held above the closing keyboard and ride down with it.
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
        {/* The wordmark at text-2xl so its lowercase letters match other menus' capital titles. */}
        <h2 className="text-base font-semibold text-fg truncate"><ThemeWordmark className="text-2xl" /></h2>
        <CloseButton onClick={onClose} label="Close menu" />
      </div>
          {/* Search and New session float over the list's foot: pulled up by their own height, order 1 so
              they sit between list and tiles, no backing (rows fade only at the list's own edge). The search
              text stays 16px (globals.css): smaller makes iOS zoom on focus. Hidden while the New session
              form is open, which replaces the list. */}
          {/* data-tab-push="stay": no fade or move while the tab bar rises over it. A mask on a glass surface
              switches its blur off. */}
      {/* While the text field (not the filter button) has focus the box stands alone above the keyboard:
          no New session button, no tab bar (phone-density.css, [data-menu-searching]). */}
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

export interface PlaceTile { key: string; label: string; icon: React.ReactNode; dot?: string | null; count?: number; onOpen: () => void; current?: boolean }

/** One tile: the app's first-level card, a quarter of the row so four always fit the screen. */
function Tile({ t, onTap }: { t: PlaceTile; onTap: () => void }) {
  return (
    <button
      type="button"
      onClick={onTap}
      aria-current={t.current ? 'page' : undefined}
      // justify-start: the icon stays put for one- or two-line names. The current tab rests in the hover colour.
      className={`${CARD_LEVEL_1} coarse-roomy relative min-w-0 flex flex-col items-center justify-start gap-1 px-1 py-2.5 transition-colors ${t.current ? 'bg-inset text-fg' : 'text-fg-2 hover:text-fg hover:bg-inset'}`}
    >
      {/* The warning dot sits on the icon itself. */}
      <span className="relative shrink-0 [&_svg]:w-5 [&_svg]:h-5">
        {t.icon}
        {t.dot && <span className={`absolute -top-0.5 -right-1 w-2 h-2 rounded-full ${t.dot}`} />}
        {!!t.count && <UpdateCount count={t.count} />}
      </span>
      {/* A two-line name takes no more room than a one-line one (-my-1 cancels the extra height), so every
          tile is the same size and the icon does not move. */}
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
    // Every page fades above the bar, the Sessions list included (each phone page has its own solid base,
    // so a glass block keeps its backdrop). `full`: a "stay" block's height before the bar moved.
    .map((el) => {
      const r = el.getBoundingClientRect();
      const full = el.dataset.tabPush === 'stay' ? (Number(el.dataset.fullH) || el.offsetHeight) : 0;
      // A "stay" block may already be shortened (a second move while the bar is up): its resting bottom is its top plus its full height.
      return { el, bottom: full ? r.top + full : r.bottom, full };
    });
}

/** The phone's tab bar (ScreenMenuFooter builds the tiles): four tabs with a handle above them, and under them a second
 *  row, Games and the pinned pages, kept out of sight below the screen's edge. A swipe up (or a tap on the handle) slides
 *  the whole bar up so that row comes into view beneath them. It follows the finger and settles up or down on
 *  release (past half, or a flick); a swipe down, a tap outside, Back or Escape lowers it.
 *  The page stays still: the part the bar covers is hidden and fades out above it. One script moves bar and
 *  fade together so they cannot drift apart. */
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
        // The block is made SHORTER from the bottom, never masked or clipped: on an iPhone a mask or
        // clip-path on or around a glass surface switches its blur off. The bottom margin gives back the
        // height. It also closes in step with the bar's rise, so none of it is left above the raised bar.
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
    // The page's end padding while the bar covers its foot, so a scrolling page stays reachable.
    // Set straight to the end state so it never waits on animation frames.
    lift.current?.closest<HTMLElement>('.session-menu, .screen-view, [data-tab-scope]')?.style.setProperty('--tab-raise', `${-to}px`);
    const ms = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 300;
    if (!ms || from === to) { paint(to); p.target = null; return; }
    // A timer beside the frames: WebKit under heavy blur can starve requestAnimationFrame.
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
        {/* The tapered line above the tiles; it rises with them. */}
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
  missingProject?: boolean; notSyncedYet?: boolean; mesh?: import('../../../shared/mesh-devices-types').MeshChatFact;
}

/** Every past chat not open now, newest first, filtered by the search box.
 *  Drawn INSIDE the session list's scroller so open and past chats scroll as one list.
 *  Fetched once per opening from the list the Resume page reads (session.browse, which already leaves
 *  out open chats).
 *  useChunkedReveal (renderer-lists rule): 1,600 past chats must not all be built when the menu opens. */
export function ScreenMenuPrevious({ openIds, onOpen, onDetails }: {
  openIds: ReadonlySet<string>; onOpen: (row: PastRow) => void;
  onDetails?: (id: string, name: string) => void;
}) {
  const [rows, setRows] = useState<PastRow[] | null>(null);
  // Chats marked complete are hidden until Show complete is on, as in Resume.
  const f = useMenuFilters();
  const q = useScreenMenuQuery();
  const registry = useTagRegistry();
  // A failed read is its own state: an empty list would claim there are no past chats.
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void window.claude.session.browse().then((all: PastRow[]) => {
      if (!live) return;
      setRows(all.filter((r) => !openIds.has(r.sessionId)).sort((a, b) => b.lastModified - a.lastModified));
    }).catch((e) => {
      console.warn('[phone-menu] past chats could not be read:', e);
      if (live) setFailed(true);
    });
    return () => { live = false; };
    // Once per opening (the menu remounts this on every open), and again on Try again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);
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
  const [matching, hiddenComplete] = useMemo(() => {
    const all = (rows ?? []).filter((x) => (!f.project || x.projectPath === f.project)
      && (!f.tag || !!x.tags?.includes(f.tag))
      && matchesScreenQuery(x.name, q));
    const out = f.showComplete ? all : all.filter((x) => !x.flags?.complete);
    // Without saying so, a chat marked Complete looks deleted.
    return [f.oldestFirst ? out.reverse() : out, out.length ? 0 : all.length] as const;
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
  if (failed) {
    return (
      <div className="pt-1">
        <ErrorState className="mx-3 my-2" variant="inline" message={'Couldn\u2019t load your conversations.'} onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} />
        {spacer}
      </div>
    );
  }
  if (!rows) return spacer;
  return (
    <div className="pt-1">
      {/* Its filters live in the search box (MenuFilterPanel). */}
      <SectionLabel className="mx-3 mt-2">Previous sessions</SectionLabel>
      {hiddenComplete > 0 ? <EmptyState message={`${hiddenComplete} completed ${hiddenComplete === 1 ? 'chat is' : 'chats are'} hidden.`}
        action={{ label: 'Show complete', onClick: () => setFilters({ ...f, showComplete: true }) }} />
      : matching.length === 0 && <p className="mx-3 my-2 text-sm-tight text-fg-muted">{q || activeFilterCount(f) > 0 ? 'No past chats match.' : 'No past chats yet.'}</p>}
      {/* No day headings: each card says how long ago. One group, newest first. */}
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
  // The row's own provider wins: an Antigravity row has no model line, and the id must not be guessed from.
  if (provider === 'antigravity') return undefined;
  // Older rows carry no provider: the id says which kind (a Claude alias is Claude Code's, anything else a native model).
  const rt = sessionRuntimeLabel({ provider: claudeAliasForModelId(id) ? 'claude' : 'native', model: id });
  return rt.model ?? id.replace(/-\d{8}$/, '');
}

const PastChatCard = React.memo(function PastChatCard({ row: r, tagsById, actions }: { row: PastRow; tagsById: ReadonlyMap<string, TagRecord>; actions: PhoneCardActions }) {
  const brand = r.lastUsedModel ? resolveModelBrand(r.lastUsedModel.modelId, r.lastUsedModel.providerType) : null;
  // A chat that lives on another device names it where the model goes, as the Resume list does.
  const away = r.mesh && !r.mesh.isThisDevice ? r.mesh : undefined;
  const model: PhoneCardModel = {
    id: r.sessionId,
    name: r.name,
    folder: r.projectPath.replace(/\\/g, '/').split('/').pop() ?? '',
    // The same short name open chats' cards use; the raw id only for a model with no short name.
    model: away ? away.deviceName : shortModelName(r.lastUsedModel?.modelId, r.provider),
    modelIcon: away ? undefined : brand?.icon,
    modelColor: away ? undefined : brand?.color,
    lastModified: r.lastModified,
    pinned: !!r.flags?.priority,
    tags: (r.tags ?? []).map((id) => tagsById.get(id)).filter((t): t is TagRecord => !!t),
    note: !!r.note,
    complete: !!r.flags?.complete,
    // Resume's own words. A chat that has not synced has nothing to show, so it is not tappable.
    blocked: r.missingProject && !away ? COPY.resumeMissingProject : r.notSyncedYet ? COPY.resumeNotSynced : undefined,
    unopenable: !!r.notSyncedYet,
  };
  return <PhoneSessionCard model={model} actions={actions} />;
});
