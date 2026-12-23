// The band across a full-screen view (Pages, Projects): same height, drag region, window
// buttons and destinations as the app header; three columns, the sides equal when there is room so the title is centred.
// No border underneath: the framed pane's edge is the divider.
import React, { useRef } from 'react';
import { CaptionButtons, MacTrafficLights, ProjectsButton, SettingsGearButton, showCaptionButtons } from './HeaderBar';
import { PagesButton, PinnedPageButtons } from './pages/PagesButton';
import { ON_INSET_CONTROL } from './header/control-states';
import { useWallpaperHeaderInk } from '../hooks/use-wallpaper-header-ink';
import { usePhonePlaces, PhonePlaceTop, PhonePlaceFoot } from './header/phone-place-nav';

export interface ScreenBandProps {
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  /** Which destination this is; a focused pinned page lights its own button instead. */
  active: 'pages' | 'projects' | 'marketplace' | null;
  title: React.ReactNode;
  icon?: React.ReactNode;
  onBack: () => void;
  backLabel?: string;
  /** A screen's own control, before "Back to chat". */
  extra?: React.ReactNode;
}

export function ScreenBand({ settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, active, title, icon, onBack, backLabel = 'Back to chat', extra }: ScreenBandProps) {
  const headerRef = useRef<HTMLDivElement>(null);
  // Float chrome only: the header's wallpaper icon tint, leaving the chat's bottom controls alone.
  useWallpaperHeaderInk(headerRef, { inkBottom: false });
  // Phone layout: a place is a page of the ☰ menu (phone-place-nav).
  if (usePhonePlaces()) {
    return (
      <>
        <PhonePlaceTop title={title} onClose={onBack} extra={extra} />
        <PhonePlaceFoot current={active} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge} floating />
      </>
    );
  }
  return (
    <div
      ref={headerRef}
      // WHY not three equal thirds: a page's notes did not fit one, so they drew over the right column and the page's
      // Settings button could not be pressed. Each side keeps what its buttons need; the middle gives way.
      // Below 640px three columns overlap, so the title and pinned pages hide.
      className="header-bar !relative grid grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] max-sm:flex max-sm:justify-between items-center h-10 px-2 sm:px-3 shrink-0 select-none"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <MacTrafficLights headerRef={headerRef} />
      {/* Class hooks for the 'float' chrome style only (float-chrome.css). */}
      <div className="header-controls-left flex items-center gap-1 sm:gap-2">
        <SettingsGearButton settingsOpen={settingsOpen} onToggleSettings={onToggleSettings} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge} />
        <PagesButton active={active === 'pages'} />
        <ProjectsButton active={active === 'projects'} />
        <PinnedPageButtons className="max-sm:hidden" />
      </div>
      <div className="flex max-sm:hidden items-center justify-center gap-2 min-w-0 px-3 text-sm font-medium text-fg">
        {icon && <span className="shrink-0 text-fg-muted flex">{icon}</span>}
        {title}
      </div>
      <div className="header-controls-right flex items-center justify-end gap-1 sm:gap-2">
        {extra}
        {/* A light inset pill, not a filled button, matching the window buttons; "Esc ·" is dropped
            at phone width. */}
        <div className="flex bg-inset rounded-md p-0.5">
          <button
            type="button"
            onClick={onBack}
            aria-label={backLabel}
            className={`px-2 py-1 rounded-sm flex items-center gap-1.5 text-xs leading-none whitespace-nowrap ${ON_INSET_CONTROL}`}
          >
            <span aria-hidden="true" className="hidden sm:inline text-fg-muted">Esc</span>
            <span aria-hidden="true" className="hidden sm:inline text-fg-faint">·</span>
            <span>{backLabel}</span>
          </button>
        </div>
        {showCaptionButtons() && <CaptionButtons />}
      </div>
    </div>
  );
}
