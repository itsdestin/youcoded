// Phone places design round (2026-12-10, youcoded-dev docs/active/design/2026-12-10-phone-places): Projects, Pages,
// pinned pages and Games on a phone, styled after the ☰ menu page (Destin, 2026-12-10: "styled after the youcoded/session
// menu page with similar buttons and top header spacing/margins/font size/etc."). Practice app only until he picks one
// (workbenchPlaceNav: every real build reads 'today', so nothing here draws outside the workbench yet).
//
// Reused, not new: the head is the menu's (`dialog-header`, min-h-12 px-3 py-2, the shared ✕ or Settings' ‹); the foot
// is the menu's own tile row (ScreenMenuFooter).
// ‹ is a Back press (useDismissTop), exactly what the phone's back-swipe does.
import React, { useEffect, useRef } from 'react';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { useDismissTop } from '../../hooks/use-esc-close';
import { DialogBackButton } from '../ui/Dialog';
import { CloseButton } from '../ui/CloseButton';
import { workbenchPlaceNav, type PlaceNav } from '../../workbench-mode';
import { useArtifactDispatch } from '../../state/ArtifactContext';
import { ScreenMenuFooter } from '../OverflowMenu';
import { useGameDispatch, useGameState } from '../../state/game-context';

/** Which design the phone draws ('today' on a computer, and in every real build for now). */
export function usePlaceNav(): PlaceNav {
  const phone = usePhoneLayout();
  return phone ? workbenchPlaceNav() : 'today';
}

/** The menu's head for a place: the title where the menu has its logo, and the ✕ at right (e, g) — or Settings' ‹
 *  before the title (f). onBack: a screen with steps of its own (Games: a game, then the list) goes back one step. */
export function PhonePlaceTop({ title, variant, onClose, onBack, extra }: { title: React.ReactNode; variant: PlaceNav; onClose: () => void; onBack?: () => void; extra?: React.ReactNode }) {
  const dismissTop = useDismissTop();
  const back = variant === 'f' || !!onBack;
  return (
    <div className="dialog-header flex items-center justify-between gap-2 shrink-0 min-h-12 px-3 py-2 select-none">
      <div className={`flex items-center gap-1 min-w-0 ${back ? '-ml-1.5' : ''}`}>
        {back && <DialogBackButton page onClick={onBack ?? dismissTop} />}
        {/* text-xl: a capitalised title at the menu logo's height (the logo is 24px lowercase, whose small letters
            stand as tall as 20px capitals). */}
        <h2 className="text-xl font-semibold text-fg truncate">{title}</h2>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {extra}
        {variant !== 'f' && <CloseButton onClick={onClose} label="Back to chat" />}
      </div>
    </div>
  );
}

/** The menu's own tile row under a place (Destin, 2026-12-10: "those bottom bar buttons don't look like what currently
 *  exists in the built apps youcoded tab. they should use the same buttons"): ScreenMenuFooter itself, the very tiles,
 *  icons and badges of the ☰ menu. Games, from a place, closes the place first (App closes Games when a place opens).
 *  `floating` pins it to the screen's foot when the host column cannot take it as a last child (ScreenBand is at the top
 *  of Projects and Pages); it then tells the screen its height. */
export function PhonePlaceFoot({ variant, onOpenSettings, settingsBadge, settingsDangerBadge, floating = false }: { variant: PlaceNav; onOpenSettings: () => void; settingsBadge?: boolean; settingsDangerBadge?: boolean; floating?: boolean }) {
  const dispatch = useArtifactDispatch();
  const game = useGameState();
  const gameDispatch = useGameDispatch();
  const openGames = () => {
    dispatch({ type: 'PROJECT_VIEW_CLOSED' }); dispatch({ type: 'PAGE_VIEW_CLOSED' });
    if (!game.panelOpen) gameDispatch({ type: 'TOGGLE_PANEL' });
  };
  // WHY measured: one write per resize (performance rule 6), so the screen leaves exactly the foot's room.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current; if (!floating || !el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty('--place-foot-h', `${el.offsetHeight}px`));
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--place-foot-h'); };
  }, [floating]);
  if (variant === 'g') return null;
  return (
    <div ref={ref} className={`phone-place-foot shrink-0 flex flex-col bg-panel pb-[env(safe-area-inset-bottom)] ${floating ? 'phone-place-foot--floating fixed inset-x-0 bottom-0 z-[41]' : ''}`}>
      <ScreenMenuFooter activeSessionId={null} onToggleSettings={onOpenSettings} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge}
        onToggleGamePanel={openGames} gamePanelOpen={game.panelOpen} gameConnected={game.connected} challengePending={game.challengeFrom !== null} />
    </div>
  );
}
