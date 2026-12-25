// Phone places: Projects, Pages, pinned pages and Games drawn as pages of the ☰ menu, reusing
// its head and tab bar (ScreenMenuFooter). ✕ and the phone's back-swipe return to the chat.
import React, { useEffect, useRef } from 'react';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { DialogBackButton } from '../ui/Dialog';
import { CloseButton } from '../ui/CloseButton';
import { ScreenMenuFooter, type PhoneTab } from '../OverflowMenu';
import { goPhone } from './phone-tabs';
import { held, releaseSpeed, trailPush } from './phone-session-menu';
import { usePhoneNoChatYet } from './phone-first-session';

const noop = () => {};
import { useGameState } from '../../state/game-context';

/** True where places are drawn as the menu's pages: the phone layout (computers keep the band across the top). */
export function usePhonePlaces(): boolean {
  return usePhoneLayout();
}

/** The menu's head for a place: the title where the menu has its logo and the ✕ at right, back to the chat. A screen
 *  with steps of its own (Games: a game, then the list) passes onBack and gets Settings' ‹ before the title. */
export function PhonePlaceTop({ title, onClose, onBack, extra, hideClose = false }: { title: React.ReactNode; onClose: () => void; onBack?: () => void; extra?: React.ReactNode; hideClose?: boolean }) {
  const noChatYet = usePhoneNoChatYet();
  return (
    <div className="dialog-header flex items-center justify-between gap-2 shrink-0 min-h-12 px-3 py-2 select-none">
      {/* -my-0.5 with ‹: the 36px button would otherwise make this head 4px taller than the menu's. */}
      <div className={`flex items-center gap-1 min-w-0 ${onBack ? '-ml-1.5 -my-0.5' : ''}`}>
        {onBack && <DialogBackButton page onClick={onBack} />}
        {/* text-xl: a capitalised title at the height of the menu's lowercase 24px logo. */}
        <h2 className="text-xl font-semibold text-fg truncate">{title}</h2>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {extra}
        {/* Hidden until the first chat exists: there is nothing to go back to. */}
        {!noChatYet && !hideClose && <CloseButton onClick={onClose} label="Back to chat" />}
      </div>
    </div>
  );
}

/** The phone's tab bar under a screen: the same tiles as the ☰ menu. `current` lights this screen's
 *  tab; `floating` pins it to the foot when the host column cannot take it as a last child, and
 *  then tells the screen its height. */
export function PhonePlaceFoot({ current, settingsBadge, settingsDangerBadge, floating = false }: { current: PhoneTab | null; settingsBadge?: boolean; settingsDangerBadge?: boolean; floating?: boolean }) {
  const game = useGameState();
  // z-10 is enough inside the place's z-40 layer; above 30 it would count as a popup Escape closes.
  // Measured so the screen leaves exactly the foot's room (one write per resize).
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current; if (!floating || !el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty('--place-foot-h', `${el.offsetHeight}px`));
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--place-foot-h'); };
  }, [floating]);
  return (
    // No fill of its own: a solid block would stay put while the drawer rises out of it. The screen
    // leaves --place-foot-h of room, and the phone page surface (globals.css) is behind it.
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
* Swipe a phone screen away to the left, back to the chat; same gesture as usePhoneMenuSwipe.
* One document listener because the screens are drawn by four components; phone-tabs' 'chat' closes them all.
* Not claimed: sideways scrollers (.scroll-mask-x), text boxes, sliders, a page's frame, a running game.
* `data-phone-swipe` lets globals.css keep sideways touches from the iPhone's web engine.
*/
export function usePhonePlaceSwipe(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    root.setAttribute('data-phone-swipe', '');
    let g: { id: number; x0: number; y0: number; t0: number; on: boolean; dx: number; el: HTMLElement; dim: HTMLElement | null; raf: number; trail: Array<{ x: number; t: number }> } | null = null;
    const down = (e: PointerEvent) => {
      g = null;
      if (e.pointerType === 'mouse' || !e.isPrimary) return;
      const t = e.target as Element | null;
      // [data-swipe-away]: Marketplace and Library are plain fixed pages, not .screen-view.
      const el = t?.closest?.('.screen-view, .phone-page-shell, [data-swipe-away]') as HTMLElement | null;
      if (!el || el.classList.contains('invisible')) return;
      // Settings stays mounted while closed, parked off-screen to the right: only an open one can be swiped.
      if (el.classList.contains('phone-page-shell') && !el.classList.contains('translate-x-0')) return;
      if (t!.closest('.scroll-mask-x, input, textarea, select, [contenteditable="true"], [role="slider"], iframe, canvas')) return;
      // A running game uses sideways swipes itself (ArcadeShell marks data-game-open); the Games list swipes away.
      if (t!.closest('[data-game-open]') && !t!.closest('.dialog-header')) return;
      // Settings dims the chat behind it; that layer clears in step with the finger, else the chat
      // appears dark and then brightens. Found by position: SettingsPanel draws it just before the panel.
      const before = el.classList.contains('phone-page-shell') ? el.previousElementSibling as HTMLElement | null : null;
      const dim = before?.classList.contains('layer-scrim') ? before : null;
      g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: e.timeStamp, on: false, dx: 0, el, dim, raf: 0, trail: [] };
    };
    const move = (e: PointerEvent) => {
      const s = g;
      if (!s || e.pointerId !== s.id) return;
      const dx = e.clientX - s.x0, dy = e.clientY - s.y0;
      if (!s.on) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (dx > -10 || Math.abs(dy) >= Math.abs(dx) || held(s.t0, e)) { g = null; return; }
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
        // Wait until the screen is really closed before dropping the offset: a phone can take more than
        // two frames, which flashes an open Settings back. Gone, hidden or parked; one-second limit.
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
