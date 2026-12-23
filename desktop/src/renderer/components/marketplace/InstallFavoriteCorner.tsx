import FavoriteStar from './FavoriteStar';
import BrailleSpinner from '../BrailleSpinner';
import { Tooltip } from '../ui';
import { useNetworkOnline } from '../../hooks/useNetworkOnline';

export const OFFLINE_INSTALL = 'Installing needs the internet';

/** Spread onto an Install button: greyed, with why, while there is no internet. */
export function useOfflineInstall(): { disabled?: boolean; title?: string } {
  return useNetworkOnline() ? {} : { disabled: true, title: OFFLINE_INSTALL };
}

interface Props {
  installed: boolean;
  installing: boolean;
  favorited: boolean;
  onInstall: () => void;
  onToggleFavorite: () => void;
  /** In the title row, not floating in the corner. */
  inline?: boolean;
}

/** Tile corner: download arrow → spinner → favourite star, all at the same position. */
export default function InstallFavoriteCorner({
  installed, installing, favorited, onInstall, onToggleFavorite, inline = false,
}: Props) {
  const place = inline ? '' : 'absolute top-1.5 right-1.5 bg-panel/90';
  const offline = !useNetworkOnline();

  if (installed) {
    return (
      <FavoriteStar
        corner={!inline}
        size="sm"
        filled={favorited}
        onToggle={onToggleFavorite}
      />
    );
  }

  if (installing) {
    // No backdrop-blur (compositing cost).
    return (
      <span
        role="status"
        aria-label="Installing"
        className={`${place} p-1 rounded-md font-mono leading-none select-none`}
      >
        <BrailleSpinner size="sm" colorCycle={false} className="text-accent" />
      </span>
    );
  }

  return (
    <Tooltip text={offline ? OFFLINE_INSTALL : 'Install'}>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); if (!offline) onInstall(); }}
        aria-label="Install"
        aria-disabled={offline || undefined}
        className={`${place} p-1 rounded-md transition-colors ${offline ? 'text-fg-faint cursor-default' : 'text-fg-dim hover:text-fg'}`}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </button>
    </Tooltip>
  );
}
