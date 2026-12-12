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

const noop = () => {};
import { useGameState } from '../../state/game-context';

/** True where places are drawn as the menu's pages: the phone layout (computers keep the band across the top). */
export function usePhonePlaces(): boolean {
  return usePhoneLayout();
}

/** The menu's head for a place: the title where the menu has its logo and the ✕ at right, back to the chat. A screen
 *  with steps of its own (Games: a game, then the list) passes onBack and gets Settings' ‹ before the title. */
export function PhonePlaceTop({ title, onClose, onBack, extra }: { title: React.ReactNode; onClose: () => void; onBack?: () => void; extra?: React.ReactNode }) {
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
        <CloseButton onClick={onClose} label="Back to chat" />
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
    <div ref={ref} // bg-panel only when floating over a screen's content; in Settings it sits on the drawer's own glass.
      className={`phone-place-foot shrink-0 flex flex-col ${floating ? 'phone-place-foot--floating bg-panel fixed inset-x-0 bottom-0 z-10' : ''}`}>
      {/* The open/toggle handlers are unused here: every tile goes through the tab navigator (phone-tabs.ts). */}
      <ScreenMenuFooter current={current} activeSessionId={null} onToggleSettings={noop} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge}
        onToggleGamePanel={noop} gamePanelOpen={game.panelOpen} gameConnected={game.connected} challengePending={game.challengeFrom !== null} />
    </div>
  );
}
