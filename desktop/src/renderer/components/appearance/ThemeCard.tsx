// One theme in Settings → Appearance: a framed picture over a thin strip. The favourite star
// is always shown (no hover on touch).

import { useState, type KeyboardEvent } from 'react';
import type { LoadedTheme } from '../../themes/theme-types';
import { themePreviewSrc } from '../../themes/builtin/previews';
import { Tooltip } from '../ui';

type Props = {
  theme: LoadedTheme;
  active: boolean;
  favorite: boolean;
  onSelect: () => void;
  onToggleFavorite: () => void;
  /** Only on the user's own themes. */
  onShare?: () => void;
  /** The registry's preview URL, for a theme with no local preview.png. */
  fallbackPreview?: string;
  /** The library has not answered yet. */
  previewPending?: boolean;
};

const StarGlyph = ({ filled }: { filled: boolean }) => (
  <svg width={14} height={14} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={filled ? 0 : 1.8} strokeLinejoin="round" aria-hidden>
    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
  </svg>
);
const ShareGlyph = () => (
  <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
    <line x1="8.6" y1="13.5" x2="15.4" y2="17.5" /><line x1="15.4" y1="6.5" x2="8.6" y2="10.5" />
  </svg>
);

function CardIcons({ favorite, onToggleFavorite, onShare, name }: {
  favorite: boolean; onToggleFavorite: () => void; onShare?: () => void; name: string;
}) {
  const tone = 'text-fg-faint hover:text-fg-2';
  const btn = 'px-1 py-0.5 rounded-sm coarse-hit focus:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors';
  return (
    <div className="flex items-center shrink-0">
      {onShare && (
        <Tooltip text="Publish to Marketplace">
          <button type="button" onClick={(e) => { e.stopPropagation(); onShare(); }} aria-label={`Publish ${name} to the marketplace`} className={`${btn} ${tone}`}>
            <ShareGlyph />
          </button>
        </Tooltip>
      )}
      <Tooltip text={favorite ? 'Remove from favorites' : 'Add to favorites'}>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onToggleFavorite(); }}
          aria-label={favorite ? `Remove ${name} from favorites` : `Add ${name} to favorites`}
          aria-pressed={favorite}
          className={`${btn} ${favorite ? 'text-accent' : tone}`}
        >
          <StarGlyph filled={favorite} />
        </button>
      </Tooltip>
    </div>
  );
}

/**
 * Own preview.png, else the library's copy (installing a community theme does not download
 * preview.png), else its colours.
 */
function Preview({ theme, fallback, pending, className }: { theme: LoadedTheme; fallback?: string; pending?: boolean; className: string }) {
  const own = themePreviewSrc(theme);
  const sources = [own, fallback].filter((x): x is string => !!x);
  const [attempt, setAttempt] = useState(0);
  const src = sources[attempt];
  // A plain frame while the library answers, so the gradient does not flash first.
  if (!src && pending) return <div className={`${className} bg-inset`} aria-hidden="true" />;
  if (!src) {
    return <div className={className} style={{ background: `linear-gradient(135deg, ${theme.tokens.canvas}, ${theme.tokens.accent})` }} aria-hidden="true" />;
  }
  return <img src={src} alt="" className={`${className} object-cover object-top`} onError={() => setAttempt((n) => n + 1)} />;
}

/** Shared with the Marketplace and Library theme cards. */
export const THEME_PREVIEW_FRAME = 'rounded-md overflow-hidden border border-edge-dim';

export function ThemeCard({ theme, active, favorite, onSelect, onToggleFavorite, onShare, fallbackPreview, previewPending }: Props) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); }
  };
  // div+role=button so nested buttons are valid. Not .layer-surface: N backdrop-filters hit the
  // Windows paint bug.
  const shell = {
    'data-active-theme': active || undefined,
    role: 'button' as const,
    tabIndex: 0,
    'aria-label': `${theme.name}${active ? ' (active)' : ''}`,
    'aria-pressed': active,
    onClick: onSelect,
    onKeyDown,
  };
  const activePill = active && (
    <span className="shrink-0 text-4xs font-medium px-1.5 py-0.5 rounded-full bg-accent/15 text-accent">Active</span>
  );

  return (
    <div {...shell} className={`relative rounded-lg overflow-hidden cursor-pointer bg-panel border p-1 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${active ? 'border-accent' : 'border-edge-dim hover:border-edge'}`}>
      <div className={`aspect-video ${THEME_PREVIEW_FRAME}`}>
        <Preview theme={theme} fallback={fallbackPreview} pending={previewPending} className="w-full h-full" />
      </div>
      <div className="flex items-center gap-1 pl-1 h-5">
        <span className="text-2xs font-medium text-fg truncate">{theme.name}</span>
        {activePill}
        <span className="flex-1" />
        <CardIcons favorite={favorite} onToggleFavorite={onToggleFavorite} onShare={onShare} name={theme.name} />
      </div>
    </div>
  );
}
