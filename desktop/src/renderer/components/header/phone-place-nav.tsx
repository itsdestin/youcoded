// Phone places (2026-12-10, youcoded-dev docs/active/design/2026-12-10-phone-places): Projects, Pages, pinned pages and
// Games on a phone are pages of the ☰ menu (Destin, 2026-12-10: "styled after the youcoded/session menu page with similar
// buttons and top header spacing/margins/font size/etc."; design e picked the same day).
//
// Reused, not new: the head is the menu's (`dialog-header`, min-h-12 px-3 py-2, the shared ✕); the foot is the menu's own
// tile row (ScreenMenuFooter). The phone's back-swipe still goes back to the menu (useBackReturn).
import React, { useEffect, useRef } from 'react';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { DialogBackButton } from '../ui/Dialog';
import { CloseButton } from '../ui/CloseButton';
import { useArtifactDispatch } from '../../state/ArtifactContext';
import { ScreenMenuFooter } from '../OverflowMenu';
import { useGameDispatch, useGameState } from '../../state/game-context';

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

/** The menu's own tile row under a place (Destin, 2026-12-10: "those bottom bar buttons don't look like what currently
 *  exists in the built apps youcoded tab. they should use the same buttons"): ScreenMenuFooter itself, the very tiles,
 *  icons and badges of the ☰ menu. Games, from a place, closes the place first (App closes Games when a place opens).
 *  `floating` pins it to the screen's foot when the host column cannot take it as a last child (ScreenBand is at the top
 *  of Projects and Pages); it then tells the screen its height. */
export function PhonePlaceFoot({ onOpenSettings, settingsBadge, settingsDangerBadge, floating = false }: { onOpenSettings: () => void; settingsBadge?: boolean; settingsDangerBadge?: boolean; floating?: boolean }) {
  const dispatch = useArtifactDispatch();
  const game = useGameState();
  const gameDispatch = useGameDispatch();
  const openGames = () => {
    dispatch({ type: 'PROJECT_VIEW_CLOSED' }); dispatch({ type: 'PAGE_VIEW_CLOSED' });
    if (!game.panelOpen) gameDispatch({ type: 'TOGGLE_PANEL' });
  };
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
    <div ref={ref} className={`phone-place-foot shrink-0 flex flex-col bg-panel ${floating ? 'phone-place-foot--floating fixed inset-x-0 bottom-0 z-10' : ''}`}>
      <ScreenMenuFooter activeSessionId={null} onToggleSettings={onOpenSettings} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge}
        onToggleGamePanel={openGames} gamePanelOpen={game.panelOpen} gameConnected={game.connected} challengePending={game.challengeFrom !== null} />
    </div>
  );
}
