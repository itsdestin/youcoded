// A speech bubble at the bottom right: the one voice of the tour and every tip, with the coach
// mark's accent shape. A tip is said by the buddy (`pose`); the tour is not.
import React from 'react';
import { createPortal } from 'react-dom';
import { OverlayPanel, CONTENT_Z } from '../overlays/Overlay';
import { Button, CloseButton } from '../ui';
import { ThemeMascot, WelcomeAppIcon } from '../Icons';
import { HINT_FILL, HINT_EDGE } from '../ViewToggleHint';

const TAIL_PX = 12;

export interface GuideBubbleButton {
  label: string;
  onClick: () => void;
  /** `next` is the one filled button. */
  role?: 'next' | 'quiet';
}

interface Props {
  /** "2 of 8" or "Tip". */
  eyebrow: string;
  children: React.ReactNode;
  buttons: GuideBubbleButton[];
  /** Given only for tips: the buddy speaks the bubble. */
  pose?: 'welcome' | 'inquisitive';
  /** Accessible name. */
  label: string;
  /** Shows the ✕. */
  onClose?: () => void;
  /** Dock under the header, for a control at the bottom of a phone screen. */
  atTop?: boolean;
  /** Draw under any popup's dimmed backdrop instead of over it (tips only; the tour must stay on top, it points at things). */
  underPopups?: boolean;
}

export default function GuideBubble({ eyebrow, children, buttons, pose, label, onClose, atTop, underPopups }: Props) {
  return createPortal(
    <div
      role="dialog"
      aria-label={label}
      data-guide-bubble=""
      className="fixed flex items-end gap-1 pointer-events-none select-none"
      style={{
        right: 16,
        // Above the input bar, or above the bare frame's strip on the welcome screen. `atTop` keeps it
        // off a phone's Start button.
        ...(atTop
          ? { top: 'calc(var(--top-chrome-height, 2.5rem) + 12px)' }
          : { bottom: 'calc(max(var(--bottom-chrome-height, 0px), var(--top-chrome-height, 2.5rem)) + 20px)' }),
        // WHY underPopups (UI-script finding, Close session): at the top layer the tip's
        // bubble sat over the popup's own bottom-right Close session button, so it could
        // not be seen or pressed. One above the side panels, below every popup's backdrop:
        // a popup is never covered, and the tip is back in view when it closes.
        zIndex: underPopups ? CONTENT_Z[1] + 1 : CONTENT_Z[4],
        maxWidth: 'calc(100vw - 2rem)',
      }}
    >
      <div className="relative pointer-events-auto mb-6">
        <OverlayPanel
          layer={4}
          className="relative flex flex-col gap-2 px-4 py-3 text-on-accent w-[22rem] max-w-[calc(100vw-8.5rem)]"
          // Inline: .layer-surface is unlayered and beats Tailwind.
          style={{
            zIndex: 'auto',
            background: HINT_FILL,
            borderColor: HINT_EDGE,
            borderRadius: 'var(--radius-lg)',
          }}
        >
          {/* A plain span, not SectionLabel: this sits on an accent fill. */}
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium text-on-accent/70">{eyebrow}</span>
            {onClose && (
              <CloseButton label={`Close ${label.toLowerCase()}`} size="icon-sm" variant="on-accent" onClick={onClose} className="shrink-0 -mr-2 -my-1" />
            )}
          </div>
          <p className="text-sm leading-snug">{children}</p>
          <div className="flex items-center justify-end gap-1 pt-1 flex-wrap">
            {buttons.map((b) => (
              <Button
                key={b.label}
                size="sm"
                variant="on-accent"
                onClick={b.onClick}
                className={b.role === 'next' ? 'font-medium' : undefined}
                // Inline: mergeClasses does not group `text-on-accent/80` with `text-accent`, and the label vanishes.
                style={b.role === 'next' ? { background: 'var(--on-accent)', color: 'var(--accent)' } : undefined}
              >
                {b.label}
              </Button>
            ))}
          </div>
        </OverlayPanel>
        {/* The tail comes AFTER the bubble so its fill hides the border where they meet. */}
        {pose && <div
          aria-hidden="true"
          className="absolute rotate-45"
          style={{
            width: TAIL_PX,
            height: TAIL_PX,
            right: -TAIL_PX / 2,
            bottom: 18,
            background: HINT_FILL,
            borderTop: `1px solid ${HINT_EDGE}`,
            borderRight: `1px solid ${HINT_EDGE}`,
          }}
        />}
      </div>
      {/* Not `scene`: companions need a big canvas. */}
      {pose && <div className="pointer-events-none shrink-0" data-guide-buddy="">
        <ThemeMascot small={false} variant={pose} fallback={WelcomeAppIcon} className="w-24 h-24 text-fg-dim" />
      </div>}
    </div>,
    document.body,
  );
}
