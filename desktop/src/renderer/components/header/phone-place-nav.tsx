// Phone places design round (2026-12-10, youcoded-dev docs/active/design/2026-12-10-phone-places): Projects, Pages,
// pinned pages and Games on a phone, styled after the ☰ menu page (Destin, 2026-12-10: "styled after the youcoded/session
// menu page with similar buttons and top header spacing/margins/font size/etc."). Practice app only until he picks one
// (workbenchPlaceNav: every real build reads 'today', so nothing here draws outside the workbench yet).
//
// Reused, not new: the head is the menu's (`dialog-header`, min-h-12 px-3 py-2, the shared ✕ or Settings' ‹); the foot
// is the menu's (its full-width 36px buttons, then ScreenMenuPlaces, the same tile row, with the place you are in lit).
// ‹ is a Back press (useDismissTop), exactly what the phone's back-swipe does.
import React, { useEffect, useRef } from 'react';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { useDismissTop } from '../../hooks/use-esc-close';
import { DialogBackButton } from '../ui/Dialog';
import { CloseButton } from '../ui/CloseButton';
import { workbenchPlaceNav, type PlaceNav } from '../../workbench-mode';
import { useArtifactDispatch, useArtifactSelector } from '../../state/ArtifactContext';
import { useGameDispatch, useGameState } from '../../state/game-context';
import { usePages } from '../pages/use-pages';
import { PageGlyph, PagesIcon } from '../pages/page-icons';
import { MAX_PINNED_PAGES } from '../../../shared/pages-types';
import { ProjectsIcon } from '../screen-icons';
import { GamepadIcon } from '../Icons';
import { ScreenMenuPlaces, type PlaceTile } from './phone-screen-menu';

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

const GearIcon = () => (
  <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
  </svg>
);

/** Where a place's main button goes in the foot (ProjectHero portals New conversation here). */
export const PLACE_FOOT_MAIN_ID = 'phone-place-foot-main';

/** The menu's foot for a place: a slot for the place's main button (the menu's New session size), then the menu's tile
 *  row with this place lit (e, f; g has no tiles). `floating` pins it to the screen's foot when the host column cannot
 *  take it as a last child (ScreenBand is at the top of Projects and Pages); it then tells the screen its height. */
export function PhonePlaceFoot({ variant, onOpenSettings, settingsDot, floating = false }: { variant: PlaceNav; onOpenSettings: () => void; settingsDot?: string | null; floating?: boolean }) {
  const dispatch = useArtifactDispatch();
  const game = useGameState();
  const gameDispatch = useGameDispatch();
  const { pages } = usePages();
  const where = useArtifactSelector((s) => s.projectViewOpen ? 'projects' : s.pageViewOpen ? (s.pageFocus && s.openPageId ? `page:${s.openPageId}` : 'pages') : null);
  const here = game.panelOpen ? 'games' : where;
  const closeGames = () => { if (game.panelOpen) gameDispatch({ type: 'TOGGLE_PANEL' }); };
  const leavePlaces = () => { dispatch({ type: 'PROJECT_VIEW_CLOSED' }); dispatch({ type: 'PAGE_VIEW_CLOSED' }); };
  const tiles: PlaceTile[] = [
    { key: 'projects', label: 'Projects', icon: <ProjectsIcon />, active: here === 'projects', onOpen: () => { closeGames(); dispatch({ type: 'PROJECT_VIEW_OPENED' }); } },
    { key: 'pages', label: 'Pages', icon: <PagesIcon />, active: here === 'pages', onOpen: () => { closeGames(); dispatch({ type: 'PAGE_VIEW_OPENED' }); } },
    { key: 'games', label: 'Games', icon: <GamepadIcon />, active: here === 'games', onOpen: () => { leavePlaces(); if (!game.panelOpen) gameDispatch({ type: 'TOGGLE_PANEL' }); } },
    ...pages.filter((p) => p.pinned).slice(0, MAX_PINNED_PAGES).map((p) => ({
      key: `page:${p.id}`, label: p.name, icon: <PageGlyph icon={p.icon} customIcon={p.customIcon} />,
      active: here === `page:${p.id}`, onOpen: () => { closeGames(); dispatch({ type: 'PAGE_OPENED', pageId: p.id, focus: true }); },
    })),
    { key: 'settings', label: 'Settings', icon: <GearIcon />, dot: settingsDot ?? null, onOpen: onOpenSettings },
  ];
  // WHY measured: the foot's height depends on whether the place has a main button, so the screen's room for it is
  // read from the foot itself (one write per resize, not per frame — performance rule 6).
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current; if (!floating || !el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty('--place-foot-h', `${el.offsetHeight}px`));
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--place-foot-h'); };
  }, [floating]);
  return (
    <div ref={ref} className={`phone-place-foot shrink-0 flex flex-col bg-panel pb-[env(safe-area-inset-bottom)] ${floating ? 'phone-place-foot--floating fixed inset-x-0 bottom-0 z-[41]' : ''}`}>
      {/* Empty unless the place puts its main button here; then the menu's spacing for its foot buttons. */}
      <div id={PLACE_FOOT_MAIN_ID} className="px-4 pt-2 flex flex-col gap-1.5 empty:hidden" />
      {variant !== 'g' ? <ScreenMenuPlaces tiles={tiles} /> : <div className="h-3" />}
    </div>
  );
}
