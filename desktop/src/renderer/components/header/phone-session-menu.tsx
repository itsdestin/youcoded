// Pieces of the phone layout's session list (youcoded-dev docs/active/design/2026-11-04-narrow-screens/,
// built 2026-12-06): the full-screen panel's position and the status lights under the chat's name.
// The menu's own content lives in phone-screen-menu.tsx.
//
// WHY a separate file: SessionStrip.tsx is already very long; these are pieces it only places.
// (The rejected shapes — sheet, side drawer, hub, the plain dropdown — were deleted at the build;
// the hub's reference copy is in youcoded-dev docs/active/prototypes/2026-11-05-phone-hub/.)
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isPhoneTabSwitch } from './phone-tabs';

/** How long the menu's slide out runs; matches --phone-page-ms in globals.css. */
const MENU_OUT_MS = 300;

/** True while the phone menu is sliding out after `open` turned false, so it stays drawn for its exit.
 *  WHY: the menu used to vanish the moment it closed (opening a chat, the ✕, a place), so nothing ever showed it
 *  leaving. State adjusted during render (React's "store the previous value" pattern), not an effect, so there is
 *  no frame in which the menu is gone before its slide starts. A reopen mid-slide simply slides it back in. */
export function usePhoneMenuLeaving(open: boolean, phone: boolean): boolean {
  const [prevOpen, setPrevOpen] = useState(open);
  const [leaving, setLeaving] = useState(false);
  if (prevOpen !== open) {
    setPrevOpen(open);
    // A tab switch (phone-tabs.ts) swaps screens in place: the menu goes at once, not sliding out over its replacement.
    setLeaving(!open && phone && !isPhoneTabSwitch());
  }
  useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(() => setLeaving(false), MENU_OUT_MS);
    return () => window.clearTimeout(t);
  }, [leaving]);
  return leaving;
}
/** True while the menu showing now was opened by a tab switch (phone-tabs.ts), so it appears in place without sliding.
 *  Read at the moment it opens (state adjusted during render, as usePhoneMenuLeaving), so the first frame is right. */
export function usePhoneMenuOpenedByTab(open: boolean): boolean {
  const [prevOpen, setPrevOpen] = useState(open);
  const [byTab, setByTab] = useState(false);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (open) setByTab(isPhoneTabSwitch());
  }
  return byTab;
}
/** Swipe the phone menu closed: it follows a finger dragged left, and a release past a third of the screen (or a
 *  flick) finishes the slide out from where the finger left it; anything less springs back.
 *  WHY (Destin, 2026-12-09: "i should be able to slide the session menu closed, kinda in reverse to the slide open
 *  animation"). The drag writes the panel's transform straight to the element (no React render per move, performance
 *  rule 6); the finishing slide is the ordinary leaving animation, started from --menu-drag-x (globals.css
 *  phone-menu-out) so it does not jump back to the start. A swipe that began on a sideways scroller (the place tiles)
 *  stays that scroller's; a mostly vertical move stays the list's scroll. The click that ends a swipe is swallowed so
 *  the card under the finger does not open. */
export function usePhoneMenuSwipe(enabled: boolean, onClose: () => void) {
  const g = useRef<{ id: number; x0: number; y0: number; on: boolean; dx: number; vx: number; t: number; el: HTMLElement; raf: number } | null>(null);
  const swallow = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  const onPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (!enabled || e.pointerType === 'mouse' || !e.isPrimary) return;
    // The app's sideways scrollers all carry scroll-mask-x (the one scroll fade), so that class finds them.
    if ((e.target as Element).closest?.('.scroll-mask-x')) return;
    g.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, on: false, dx: 0, vx: 0, t: e.timeStamp, el: e.currentTarget, raf: 0 };
  }, [enabled]);
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const s = g.current;
    if (!s || e.pointerId !== s.id) return;
    const dx = e.clientX - s.x0, dy = e.clientY - s.y0;
    if (!s.on) {
      // Decide once, after 10px: sideways-left claims the gesture, anything else gives it up for good.
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (dx > -10 || Math.abs(dy) >= Math.abs(dx)) { g.current = null; return; }
      s.on = true;
      s.x0 = e.clientX; // start following from here, so the panel does not jump by the 10px dead zone
      try { s.el.setPointerCapture(e.pointerId); } catch { /* benign: throws only when the pointer already ended; the swipe still follows the moves it gets */ }
      s.el.style.transition = 'none';
      // WHY will-change (Destin, 2026-12-09: "sliding closed feels very laggy"): the panel is a full-screen glass
      // surface; without its own layer every move repainted it on the page thread. With one, the GPU just moves it.
      s.el.style.willChange = 'transform';
    }
    const next = Math.min(0, e.clientX - s.x0);
    const dt = Math.max(1, e.timeStamp - s.t);
    s.vx = (next - s.dx) / dt;
    s.dx = next; s.t = e.timeStamp;
    // One write per frame (performance rule 6): a phone reports moves faster than it draws.
    if (!s.raf) s.raf = requestAnimationFrame(() => { s.raf = 0; s.el.style.transform = `translateX(${s.dx}px)`; });
  }, []);
  const end = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const s = g.current;
    if (!s || e.pointerId !== s.id) return;
    g.current = null;
    if (!s.on) return;
    swallow.current = true;
    window.setTimeout(() => { swallow.current = false; }, 0);
    const el = s.el;
    if (s.raf) { cancelAnimationFrame(s.raf); s.raf = 0; }
    el.style.transform = `translateX(${s.dx}px)`;
    const w = el.offsetWidth || 1;
    const past = e.type === 'pointerup' && (s.dx < -w / 3 || s.vx < -0.5);
    if (past) {
      el.style.setProperty('--menu-drag-x', `${s.dx}px`);
      // WHY scaled: the rest of the slide takes only its share of the full time, so a long swipe finishes at the
      // finger's pace instead of crawling the last stretch (floor 120ms so a flick still reads as a slide).
      el.style.setProperty('--phone-page-ms', `${Math.max(120, Math.round(MENU_OUT_MS * (1 + s.dx / w)))}ms`);
      close.current();
      return;
    }
    el.style.transition = 'transform var(--phone-page-ms) var(--phone-page-ease)';
    el.style.transform = '';
    const done = () => { el.style.transition = ''; el.style.willChange = ''; el.removeEventListener('transitionend', done); };
    el.addEventListener('transitionend', done);
  }, []);
  const onClickCapture = useCallback((e: React.MouseEvent) => {
    if (swallow.current) { e.preventDefault(); e.stopPropagation(); swallow.current = false; }
  }, []);
  return enabled ? { onPointerDown, onPointerMove, onPointerUp: end, onPointerCancel: end, onClickCapture } : {};
}

import { Tooltip } from '../ui';
import { STATUS_LABEL, type SessionStatusColor } from '../StatusDot';

/** Inline position for the phone layout's full-screen menu panel. Inline rather than classes so the
 *  panel keeps its literal class list, which tests/float-chrome-pops.test.ts and the float chrome's
 *  `.session-menu` styling read. WHY --kb-offset: it follows ANY on-screen keyboard (the menu's own
 *  search box included), so the panel's bottom stays above it (hooks/useVisualViewport.ts). */
export function phoneMenuStyle(leaving = false, covered = false, instant = false): React.CSSProperties {
  const avail = 'calc(100vh - var(--kb-offset, 0px))';
  return {
    top: 0, left: 0, right: 0, bottom: 'var(--kb-offset, 0px)', width: 'auto',
    borderWidth: 0, borderRadius: 0,
    '--session-menu-available-height': avail,
    // WHY a side slide, not the desktop dropdown's fade (globals.css → "Phone pages"): the menu is the page to the left
    // of every other one. The shadow only shows on its moving right edge; fully open, that edge is off-screen.
    // `instant`: opened by the tab bar's Sessions tab, which swaps screens in place (phone-tabs.ts). WHY no slide at all,
    // not one paused for the swap (Destin, 2026-12-10: "clicking the "sessions" button still causes a flicker
    // close/reopen"): the pause lifted after 350ms and the slide-in then played from the start.
    animation: leaving
      ? 'phone-menu-out var(--phone-page-ms) var(--phone-page-ease) forwards'
      : instant ? 'none' : 'phone-menu-in var(--phone-page-ms) var(--phone-page-ease) backwards',
    boxShadow: '8px 0 24px rgb(0 0 0 / 0.22)',
    // WHY pan-y: a sideways finger on the menu is the swipe that closes it (usePhoneMenuSwipe), so the browser must not
    // claim it. Vertical scrolling is untouched, and the place tiles' own sideways scroller still scrolls (a scroller's
    // touch-action is not narrowed by its ancestors').
    touchAction: 'pan-y',
    // Leaving: a tap on it must not land on a card that is sliding away.
    ...(leaving ? { pointerEvents: 'none' } : {}),
    // WHY step down while a popup is over it (Destin, 2026-12-09: "the session details popup (and closing it) is bugged
    // out ... the close animation is just flickery/jittery"): the popups (Session details, Rename, the close question)
    // sit at the popup layer, far below this menu's z-9000. The menu used to close for them and be rebuilt from scratch
    // when they closed: it faded in again, re-fetched the past chats, popped the cards back in, and lost the search
    // and the scroll position. Now it stays, just below the popup layer's scrim (60), which blurs it like any popup's
    // background, and comes back up untouched when the popup closes.
    ...(covered ? { zIndex: 55 } : {}),
  } as React.CSSProperties;
}

// The status palette the strip's own dots use (SessionStrip DOT_BG) — status
// colours are theme-independent by rule, so they are fixed here too.
const LIGHT_BG: Record<SessionStatusColor, string> = {
  green: 'bg-green-400', red: 'bg-red-400', amber: 'bg-amber-400', blue: 'bg-blue-400', gray: 'bg-gray-500',
};

/** Round 3, Destin: "maybe a row of indicator lights very small below the
 *  name". One tiny light per OTHER open session, in strip order, coloured by
 *  its status — so "another chat needs you" shows without opening the list.
 *  Grey (idle) sessions are drawn faint so the coloured ones stand out. */
export function SessionLights({ ids, activeId, statuses, ringActive = false }: { ids: string[]; activeId: string | null; statuses?: Map<string, SessionStatusColor>; ringActive?: boolean }) {
  const others = ids.filter((id) => id !== activeId);
  // ringActive (phone menu alternative, D-1): this chat's own light joins the row, in strip
  // order, inside a ring like the selected pill's outline in the wide session switcher. It
  // replaces the dot that sat before the name, so a lone chat still shows its one ringed light.
  const shown = ringActive ? ids : others;
  if (shown.length === 0) return null;
  const counts = new Map<SessionStatusColor, number>();
  for (const id of others) { const c = statuses?.get(id) ?? 'gray'; counts.set(c, (counts.get(c) ?? 0) + 1); }
  const label = [...counts].map(([c, n]) => `${n} ${STATUS_LABEL[c].toLowerCase()}`).join(', ');
  return (
    <Tooltip text={`Other sessions: ${label}`}>
      {/* Not its own button: the name stack around it (HeaderBar) takes every click (round 4).
          `session-lights` fades while the list is open — globals.css. */}
      <span className="session-lights flex items-center justify-center gap-0.75 h-1.5 transition-opacity" aria-label={`Other sessions: ${label}`}>
        {shown.slice(0, 12).map((id) => {
          const c = statuses?.get(id) ?? 'gray';
          const dot = <span data-status={c} className={`w-1 h-1 rounded-full ${LIGHT_BG[c]} ${c === 'gray' && id !== activeId ? 'opacity-40' : ''}`} />;
          return id === activeId
            ? <span key={id} data-current className="w-2 h-2 -mx-px rounded-full border border-fg-2 flex items-center justify-center">{dot}</span>
            : <React.Fragment key={id}>{dot}</React.Fragment>;
        })}
      </span>
    </Tooltip>
  );
}
