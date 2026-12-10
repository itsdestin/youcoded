// Phone places design round (2026-12-10, youcoded-dev docs/active/design/2026-12-10-phone-places): the candidate ways
// to get around Projects, Pages, pinned pages and Games on a phone. Practice app only until Destin picks one
// (workbenchPlaceNav: every real build reads 'today', so nothing here draws outside the workbench yet).
//
// Reused, not new: the top is Settings' phone header (DialogBackButton page + the title, Destin 2026-12-10: "the back
// arrow at the top + back-swipe gesture is fine as-is"); ‹ is a Back press (useDismissTop), so it does exactly what the
// phone's back-swipe does. The bottom bar's places and order are the menu's tiles (ScreenMenuFooter).
import React from 'react';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { useDismissTop } from '../../hooks/use-esc-close';
import { DialogBackButton } from '../ui/Dialog';
import { workbenchPlaceNav, type PlaceNav } from '../../workbench-mode';
import { useArtifactDispatch, useArtifactSelector } from '../../state/ArtifactContext';
import { useGameDispatch, useGameState } from '../../state/game-context';
import { usePages } from '../pages/use-pages';
import { PageGlyph, PagesIcon } from '../pages/page-icons';
import { MAX_PINNED_PAGES } from '../../../shared/pages-types';
import { ProjectsIcon } from '../screen-icons';
import { ChatIcon, GamepadIcon } from '../Icons';

/** Which design the phone draws ('today' on a computer, and in every real build for now). */
export function usePlaceNav(): PlaceNav {
  const phone = usePhoneLayout();
  return phone ? workbenchPlaceNav() : 'today';
}

/** Settings' phone header for a place: ‹ and the title (designs a, b, d), or the title alone (c). */
export function PhonePlaceTop({ title, icon, back = true, extra, onBack }: { title: React.ReactNode; icon?: React.ReactNode; back?: boolean; extra?: React.ReactNode; onBack?: () => void }) {
  const dismissTop = useDismissTop();
  // onBack: a screen with steps of its own (Games: a game, then the list) goes back one step before it leaves.
  const goBack = onBack ?? dismissTop;
  return (
    <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3 select-none">
      <div className={`flex items-center gap-1.5 min-w-0 ${back ? '-ml-2' : ''}`}>
        {back && <DialogBackButton page onClick={goBack} />}
        {!back && icon && <span className="shrink-0 text-fg-muted flex">{icon}</span>}
        <h2 className="text-lg font-semibold text-fg truncate">{title}</h2>
      </div>
      {extra}
    </div>
  );
}

const GearIcon = () => (
  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
  </svg>
);

interface Tab { key: string; label: string; icon: React.ReactNode; active: boolean; dot?: boolean; go: () => void }

/** The bar of places along the bottom (designs b, c, d). One tap moves from any place to any other; the lit tab says
 *  where you are. More than five scroll sideways, snapping to whole tabs, like the menu's tile row. */
export function PhonePlaceBar({ variant, onOpenSettings, settingsDot, floating = false }: { variant: PlaceNav; onOpenSettings: () => void; settingsDot?: boolean; floating?: boolean }) {
  const dispatch = useArtifactDispatch();
  const game = useGameState();
  const gameDispatch = useGameDispatch();
  const { pages } = usePages();
  const where = useArtifactSelector((s) => s.projectViewOpen ? 'projects' : s.pageViewOpen ? (s.pageFocus && s.openPageId ? `page:${s.openPageId}` : 'pages') : null);
  const here = game.panelOpen ? 'games' : where;
  // Leaving games for another place closes the games screen first; leaving a place for games closes the place.
  const closeGames = () => { if (game.panelOpen) gameDispatch({ type: 'TOGGLE_PANEL' }); };
  const leavePlaces = () => { dispatch({ type: 'PROJECT_VIEW_CLOSED' }); dispatch({ type: 'PAGE_VIEW_CLOSED' }); };
  const tabs: Tab[] = [
    ...(variant === 'c' ? [{ key: 'chat', label: 'Chat', icon: <ChatIcon className="w-5 h-5" />, active: false, go: () => { closeGames(); leavePlaces(); } }] : []),
    { key: 'projects', label: 'Projects', icon: <ProjectsIcon className="w-5 h-5" />, active: here === 'projects', go: () => { closeGames(); dispatch({ type: 'PROJECT_VIEW_OPENED' }); } },
    { key: 'pages', label: 'Pages', icon: <PagesIcon className="w-5 h-5" />, active: here === 'pages', go: () => { closeGames(); dispatch({ type: 'PAGE_VIEW_OPENED' }); } },
    { key: 'games', label: 'Games', icon: <GamepadIcon className="w-5 h-5" />, active: here === 'games', go: () => { leavePlaces(); if (!game.panelOpen) gameDispatch({ type: 'TOGGLE_PANEL' }); } },
    ...pages.filter((p) => p.pinned).slice(0, MAX_PINNED_PAGES).map((p) => ({
      key: `page:${p.id}`, label: p.name, icon: <span className="w-5 h-5 flex items-center justify-center"><PageGlyph icon={p.icon} customIcon={p.customIcon} className="w-5 h-5" /></span>,
      active: here === `page:${p.id}`, go: () => { closeGames(); dispatch({ type: 'PAGE_OPENED', pageId: p.id, focus: true }); },
    })),
    { key: 'settings', label: 'Settings', icon: <GearIcon />, active: false, dot: settingsDot, go: onOpenSettings },
  ];
  return (
    // floating: pinned to the screen's foot when the host is a column the bar cannot join (ScreenBand sits at the top of
    // Projects and Pages); globals.css → "Phone places" pads that screen so nothing hides under it.
    <nav aria-label="Places" className={`phone-place-bar ${floating ? 'phone-place-bar--floating fixed inset-x-0 bottom-0 z-[41]' : ''} shrink-0 border-t border-edge-dim bg-panel pb-[env(safe-area-inset-bottom)]`}>
      <div className="flex overflow-x-auto snap-x snap-mandatory scrollbar-none px-1">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={t.go}
            aria-current={t.active ? 'page' : undefined}
            // WHY a fifth of the row each: five tabs fit any phone exactly; the sixth onward scroll into view.
            style={{ flex: '0 0 20%' }}
            className={`snap-start relative flex flex-col items-center justify-center gap-0.5 py-2 min-w-0 ${t.active ? 'text-accent' : 'text-fg-muted'}`}
          >
            {t.icon}
            {t.dot && <span aria-hidden="true" className="absolute top-1.5 right-[calc(50%-14px)] w-2 h-2 rounded-full bg-red-500" />}
            <span className={`text-2xs leading-tight max-w-full truncate px-1 ${t.active ? 'font-semibold' : ''}`}>{t.label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}
