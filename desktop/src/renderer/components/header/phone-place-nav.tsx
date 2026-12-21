// Phone places (2026-12-10, youcoded-dev docs/active/design/2026-12-10-phone-places): Projects, Pages, pinned pages and
// Games on a phone are pages of the ☰ menu (Destin, 2026-12-10: "styled after the youcoded/session menu page with similar
// buttons and top header spacing/margins/font size/etc."; design e picked the same day).
//
// Reused, not new: the head is the menu's (`dialog-header`, min-h-12 px-3 py-2, the shared ✕); the foot is the menu's own
// tab bar (ScreenMenuFooter). The ✕ and the phone's back-swipe go back to the chat.
import React, { useEffect, useRef } from 'react';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { DialogBackButton } from '../ui/Dialog';
import { CloseButton } from '../ui/CloseButton';
import { ScreenMenuFooter, type PhoneTab } from '../OverflowMenu';
import { goPhone } from './phone-tabs';
import { releaseSpeed, trailPush } from './phone-session-menu';
import { usePhoneNoChatYet } from './phone-first-session';

const noop = () => {};
import { useGameState } from '../../state/game-context';

/** True where places are drawn as the menu's pages: the phone layout (computers keep the band across the top). */
export function usePhonePlaces(): boolean {
  return usePhoneLayout();
}

/** The menu's head for a place: the title where the menu has its logo and the ✕ at right, back to the chat. A screen
 *  with steps of its own (Games: a game, then the list) passes onBack and gets Settings' ‹ before the title. */
export function PhonePlaceTop({ title, onClose, onBack, extra }: { title: React.ReactNode; onClose: () => void; onBack?: () => void; extra?: React.ReactNode }) {
  const noChatYet = usePhoneNoChatYet();
  return (
    <div className="dialog-header flex items-center justify-between gap-2 shrink-0 min-h-12 px-3 py-2 select-none">
      {/* WHY -my-0.5 with ‹ (Destin, 2026-12-10: "the top margin … is broken"): the 36px ‹ made this head 52px, 4px taller
          than the menu's, so its line and everything under it sat lower on Games' inner pages than on the menu. */}
      <div className={`flex items-center gap-1 min-w-0 ${onBack ? '-ml-1.5 -my-0.5' : ''}`}>
        {onBack && <DialogBackButton page onClick={onBack} />}
        {/* text-xl: a capitalised title at the menu logo's height (the logo is 24px lowercase, whose small letters
            stand as tall as 20px capitals). */}
        <h2 className="text-xl font-semibold text-fg truncate">{title}</h2>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {extra}
        {/* Hidden until the first chat exists (Destin, 2026-12-13: "its confusing/misleading to have an X that doesnt
            work"): there is no chat to go back to (phone-first-session.tsx). */}
        {!noChatYet && <CloseButton onClick={onClose} label="Back to chat" />}
      </div>
    </div>
  );
}

/** The phone's tab bar under a screen (ScreenMenuFooter: Sessions, Projects, Pages, Settings, and the pull-up drawer
 *  with Games and the pinned pages), the very tiles of the ☰ menu (Destin, 2026-12-10: "they should use the same
 *  buttons"). `current` lights this screen's tab. `floating` pins it to the screen's foot when the host column cannot
 *  take it as a last child (ScreenBand is at the top of Projects and Pages); it then tells the screen its height. */
export function PhonePlaceFoot({ current, settingsBadge, settingsDangerBadge, floating = false }: { current: PhoneTab | null; settingsBadge?: boolean; settingsDangerBadge?: boolean; floating?: boolean }) {
  const game = useGameState();
  // WHY z-10: the place's screen (fixed, z-40) is its own stacking layer, so 10 is enough to sit above the place's
  // own content; a z-index above 30 made it count as a separate popup that Escape should close on its own.
  // WHY measured: one write per resize (performance rule 6), so the screen leaves exactly the foot's room.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current; if (!floating || !el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty('--place-foot-h', `${el.offsetHeight}px`));
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--place-foot-h'); };
  }, [floating]);
  return (
    // WHY no fill of its own, floating or not (Destin, 2026-12-14: the drawer "has a solid background that stays where it
    // is, and dragging up makes the top half see through"): a solid block here stayed put while the bar rose out of it.
    // The screen leaves this foot its room (--place-foot-h), so nothing sits under it when it is down, and the page surface
    // behind (globals.css → "The phone page surface") is the same one every tab has.
    <div ref={ref}
      className={`phone-place-foot shrink-0 flex flex-col ${floating ? 'phone-place-foot--floating fixed inset-x-0 bottom-0 z-10' : ''}`}>
      {/* The open/toggle handlers are unused here: every tile goes through the tab navigator (phone-tabs.ts). */}
      <ScreenMenuFooter current={current} activeSessionId={null} onToggleSettings={noop} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge}
        onToggleGamePanel={noop} gamePanelOpen={game.panelOpen} gameConnected={game.connected} challengePending={game.challengeFrom !== null} />
    </div>
  );
}

/** How long (ms) a full slide off the screen takes; a partial one takes its share (the menu's own closing slide). */
const PLACE_OUT_MS = 300;

/**
 * Swipe a phone screen away to the left, back to the chat (Destin, 2026-12-10: "the swipe out back to chat also needs
 * to work from settings/projects/pages etc."). The same gesture as the ☰ menu's (usePhoneMenuSwipe): the screen
 * follows a finger dragged left; a release past a third of the way, or a flick, finishes the slide and shows the chat;
 * anything less springs back.
 * WHY one listener on the document, not handlers on each screen: the screens are drawn by four components holding
 * their state in three places; phone-tabs' navigator already knows how to close them all ('chat').
 * Not claimed: a touch on something that scrolls sideways (.scroll-mask-x), on a text box or slider, inside a page's
 * own frame, or inside a running game (games use swipes themselves). A mostly up-and-down move stays the list's scroll.
 * `data-phone-swipe` on the page lets globals.css keep sideways touches from the iPhone's web engine on these screens.
 */
export function usePhonePlaceSwipe(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    root.setAttribute('data-phone-swipe', '');
    let g: { id: number; x0: number; y0: number; on: boolean; dx: number; el: HTMLElement; dim: HTMLElement | null; raf: number; trail: Array<{ x: number; t: number }> } | null = null;
    const down = (e: PointerEvent) => {
      g = null;
      if (e.pointerType === 'mouse' || !e.isPrimary) return;
      const t = e.target as Element | null;
      // WHY [data-swipe-away] (Destin, 2026-12-14, build 28: "swipe to close still isnt working from games or marketplace"):
      // Marketplace and Library are plain fixed pages, not .screen-view, so the swipe never matched them.
      const el = t?.closest?.('.screen-view, .phone-page-shell, [data-swipe-away]') as HTMLElement | null;
      if (!el || el.classList.contains('invisible')) return;
      // Settings stays mounted while closed, parked off-screen to the right: only an open one can be swiped.
      if (el.classList.contains('phone-page-shell') && !el.classList.contains('translate-x-0')) return;
      if (t!.closest('.scroll-mask-x, input, textarea, select, [contenteditable="true"], [role="slider"], iframe, canvas')) return;
      // WHY only while a game is open: a running game uses sideways swipes itself, but the Games LIST has none, so it swipes
      // away like every other page (ArcadeShell marks its root data-game-open while a game is open).
      if (t!.closest('[data-game-open]') && !t!.closest('.dialog-header')) return;
      // WHY the dimming layer too (Destin, 2026-12-11: "a weird flicker after sliding settings closed"): Settings dims
      // the chat behind it, and that layer only began its 300ms fade once the slide was over, so the chat came into
      // view dark and then brightened. It now clears in step with the finger.
      // Found by position (SettingsPanel draws it just before the panel), not by a class of its own.
      const before = el.classList.contains('phone-page-shell') ? el.previousElementSibling as HTMLElement | null : null;
      const dim = before?.classList.contains('layer-scrim') ? before : null;
      g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, on: false, dx: 0, el, dim, raf: 0, trail: [] };
    };
    const move = (e: PointerEvent) => {
      const s = g;
      if (!s || e.pointerId !== s.id) return;
      const dx = e.clientX - s.x0, dy = e.clientY - s.y0;
      if (!s.on) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (dx > -10 || Math.abs(dy) >= Math.abs(dx)) { g = null; return; }
        s.on = true; s.x0 = e.clientX;
        s.el.style.transition = 'none';
        s.el.style.willChange = 'transform';
        if (s.dim) s.dim.style.transition = 'none';
      }
      s.dx = Math.min(0, e.clientX - s.x0);
      trailPush(s.trail, s.dx, e.timeStamp);
      // One write per frame (performance rule 6).
      if (!s.raf) s.raf = requestAnimationFrame(() => { s.raf = 0; s.el.style.transform = `translateX(${s.dx}px)`;
        if (s.dim) s.dim.style.opacity = String(Math.max(0, 1 + s.dx / (s.el.offsetWidth || window.innerWidth || 1)));
      });
    };
    const up = (e: PointerEvent) => {
      const s = g;
      if (!s || e.pointerId !== s.id) return;
      g = null;
      if (!s.on) return;
      // The click that ends the swipe must not press whatever is under the finger.
      const eat = (c: MouseEvent) => { c.preventDefault(); c.stopPropagation(); };
      document.addEventListener('click', eat, { capture: true, once: true });
      window.setTimeout(() => document.removeEventListener('click', eat, { capture: true }), 0);
      if (s.raf) { cancelAnimationFrame(s.raf); s.raf = 0; }
      const el = s.el;
      const w = el.offsetWidth || window.innerWidth || 1;
      el.style.transform = `translateX(${s.dx}px)`;
      // As for the menu: where the finger was and how fast it moved decide, also when the browser cut the touch off.
      const past = s.dx < -w / 3 || releaseSpeed(s.trail, e.timeStamp) < -0.5;
      const ms = Math.max(120, Math.round(PLACE_OUT_MS * (past ? 1 + s.dx / w : -s.dx / w)));
      const dim = s.dim;
      // The dimming layer's own fade and strength are set by Settings (300ms; 1 open, 0 closed): hand both back.
      const clear = () => {
        el.style.transition = ''; el.style.transform = ''; el.style.willChange = '';
        if (dim) { dim.style.transition = 'opacity 300ms ease-out'; dim.style.opacity = past ? '0' : '1'; }
      };
      let over = false;
      const done = () => {
        if (over) return; over = true;
        el.removeEventListener('transitionend', done);
        // goPhone marks a tab switch, so the screen's own closing slide (to the right) does not play after this one.
        if (past) goPhone('chat');
        if (!past) { clear(); return; }
        // WHY wait for the screen to be really closed, not for two frames (Destin, 2026-12-11, build 30: Settings
        // "still briefly flickers back on screen after being swiped closed"): only this swipe's own offset keeps the
        // screen off to the left. On a phone the app can take longer than two frames to mark the screen closed, and
        // taking the offset away before that put an open Settings back on screen for a moment. So the offset stays
        // until the screen is gone (removed, hidden, or parked off-screen), with a one-second limit.
        const t0 = performance.now();
        const gone = () => !el.isConnected || el.classList.contains('invisible') || el.classList.contains('translate-x-full');
        const wait = () => { if (gone() || performance.now() - t0 > 1000) clear(); else requestAnimationFrame(wait); };
        requestAnimationFrame(wait);
      };
      el.addEventListener('transitionend', done);
      window.setTimeout(done, ms + 80);
      // Next frame, so the transition starts from where the finger left the screen.
      requestAnimationFrame(() => {
        el.style.transition = `transform ${ms}ms var(--phone-page-ease)`;
        el.style.transform = past ? 'translateX(-100%)' : 'translateX(0px)';
        if (dim) { dim.style.transition = `opacity ${ms}ms var(--phone-page-ease)`; dim.style.opacity = past ? '0' : '1'; }
      });
    };
    document.addEventListener('pointerdown', down, { passive: true });
    document.addEventListener('pointermove', move, { passive: true });
    document.addEventListener('pointerup', up, { passive: true });
    document.addEventListener('pointercancel', up, { passive: true });
    return () => {
      root.removeAttribute('data-phone-swipe');
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
    };
  }, [enabled]);
}
