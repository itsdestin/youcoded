// A one-time explainer at the top of the Context tab. Dismissed forever (no "show again", on
// purpose), stored in localStorage; mirrored in state so × hides it at once.
import { useState } from 'react';

// localStorage key for the dismiss flag.
const INTRO_DISMISSED_KEY = 'pv-context-intro-dismissed';

// Storage access can throw; never during render.
function readDismissed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(INTRO_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function persistDismissed(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(INTRO_DISMISSED_KEY, '1');
  } catch {
    /* ignore — banner still hides via local state below */
  }
}

// Info-circle + close glyphs — shared module (./icons.tsx).
import { InfoIcon } from './icons';
import { CloseButton, SectionLabel } from '../ui';

export function ContextIntroBanner() {
    // Read at init so a dismissed banner never flashes.
  const [dismissed, setDismissed] = useState<boolean>(() => readDismissed());

  if (dismissed) return null;

  return (
      // shrink-0: the flex column would otherwise compress it and .layer-surface's overflow:hidden
      // would clip the text. No shadow: in-flow, not a floating overlay.
    // seg control and file cards use).
    <div className="layer-surface relative flex gap-3 p-3.5 pr-9 mb-4 shrink-0" style={{ boxShadow: 'none' }}>
      <span className="shrink-0 text-fg-dim mt-px">
        <InfoIcon size={18} />
      </span>
      <div className="min-w-0">
              {/* The design guide's section heading. */}
        <SectionLabel className="mb-1">About context</SectionLabel>
              {/* Plain words, no jargon. */}
        <p className="text-xs text-fg-2 leading-relaxed">
          These are the notes and rules YouCoded reads to understand how you want it to work. Some
          load every time you chat, some only in certain folders or situations. Open any file to see
          or edit what shapes Claude&rsquo;s behavior here.
        </p>
      </div>
            {/* Smaller than the standard 28px button, which would crowd this compact corner. */}
      <CloseButton
        className="absolute top-2 right-2 w-6 h-6 rounded-md"
        title="Dismiss — won't show again"
        label="Dismiss context intro"
        onClick={() => {
          persistDismissed();
          setDismissed(true);
        }}
      />
    </div>
  );
}
