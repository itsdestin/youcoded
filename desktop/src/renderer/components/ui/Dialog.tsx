import './Dialog.css';
import React from 'react';
import { createPortal } from 'react-dom';
import { Scrim, OverlayPanel, CONTENT_Z, stackLift, useOverlayDepth, type OverlayLayer } from '../overlays/Overlay';
import { CloseButton } from './CloseButton';
import { useScrollFade } from '../../hooks/useScrollFade';
import { ScreenMark } from '../../shoot-mode';
import { useEscClose } from '../../hooks/use-esc-close';
import { useEnterToConfirm } from '../../hooks/use-enter-to-confirm';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { useDialogFocus } from './use-dialog-focus';

/**
 * The one dialog shell. It owns three things callers get wrong on their own: the scroll body
 * (skip with `scrollBody={false}` only when the caller owns its whole surface), centring (a
 * flex wrapper, not fixed + transform, which breaks a flex-1 scroll region), and height as a
 * ceiling (no `height` prop, so a popup never jumps).
 */

/**
 * Widths derived from content (the app is monospace, 0.6em per character): prompt = two
 * action buttons side by side; panel = UI prose at 45-75ch; document = ~67ch long-form.
 * Code blocks scroll. Capped in vw so narrow windows shrink them.
 */
const DIALOG_WIDTHS = {
  prompt: 'min(340px, 88vw)',
  panel: 'min(420px, 88vw)',
  document: 'min(600px, 88vw)',
  // Two-pane settings window: a 176px page list plus a page at document width.
  wide: 'min(820px, 92vw)',
} as const;

type DialogSize = keyof typeof DIALOG_WIDTHS;

/**
 * Height cap is 1.4x the width so every size keeps one proportion (a judgment call), clamped
 * by the viewport so scrim stays visible. No vh-only or flat cap, no per-dialog height.
 */
export const DIALOG_MAX_HEIGHTS = {
  prompt: 'min(476px, calc(100vh - 6rem))',
  panel: 'min(588px, calc(100vh - 6rem))',
  document: 'min(840px, calc(100vh - 6rem))',
  // Landscape, so not 1.4x: 700px keeps all page-list rows visible.
  wide: 'min(700px, calc(100vh - 6rem))',
} as const;

export type DialogProps = {
  open: boolean;
  onClose: () => void;
  /** Omit only when the caller renders its own header (see `scrollBody`). */
  title?: string;
  /** Small second line under the title. */
  subtitle?: React.ReactNode;
  /** Left of the close button. */
  headerActions?: React.ReactNode;
  /** The X's spoken name, for a question whose own button would otherwise share it. */
  closeLabel?: string;
  /** When set, a back chevron appears left of the title. */
  onBack?: () => void;
  /** L2 popup (default) or L3 critical (destructive confirmation: heavier scrim, above popups). */
  layer?: Extract<OverlayLayer, 2 | 3>;
  /** Destructive: the theme tints the border. */
  destructive?: boolean;
  size?: DialogSize;
  /** Hold the full cap height, for dialogs whose sub-views would otherwise resize them. */
  fill?: boolean;
  /** For callers wiring their own outside-click detection. */
  panelRef?: React.Ref<HTMLDivElement>;
  /** Layout classes are owned here; prefer not to use this. */
  className?: string;
  /** False when the caller supplies its own scroll region. */
  scrollBody?: boolean;
  /** Accessible name when there is no visible title. */
  'aria-label'?: string;
  /** The `shoot` screen name (dev/workbench/screens); renders nothing outside photo-only builds. */
  screen?: string;
  /** Instead of `screen`: why there is none. tests/shoot-screens.test.ts requires one of the two. */
  noScreen?: string;
  /** While true, ✕, Escape and outside clicks do nothing. */
  busy?: boolean;
  /** Dim without blur, for the reduce-effects offer shown where blur is what is slow. */
  dimOnly?: boolean;
  /** Buttons pinned under the scrolling body. Needs `scrollBody`; ignored without it. */
  footer?: React.ReactNode;
  /**
   * The popup's main action on Enter (rules in useEnterToConfirm). The caller must NOT register
   * its own useEscClose for this popup, or it is never "top".
   */
  onEnter?: () => void;
  children: React.ReactNode;
};

/**
 * The app's ONE back button (ast-grep no-hand-rolled-dialog-back-chevron). `page`: the larger
 * 44px target for a phone's full-screen page.
 */
export function DialogBackButton({ onClick, page = false }: { onClick: () => void; page?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Back"
      className={page
        ? 'coarse-hit w-9 h-9 flex items-center justify-center rounded-md text-fg-2 hover:text-fg hover:bg-inset transition-colors shrink-0'
        : 'text-fg-muted hover:text-fg transition-colors w-7 h-7 flex items-center justify-center rounded-sm hover:bg-inset shrink-0'}
    >
      <svg className={page ? 'w-5 h-5' : 'w-4 h-4'} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

export function Dialog({
  open,
  onClose,
  title,
  subtitle,
  headerActions,
  closeLabel,
  onBack,
  layer = 2,
  destructive,
  size = 'panel',
  fill,
  panelRef,
  className = '',
  scrollBody = true,
  screen,
  busy = false,
  dimOnly = false,
  footer,
  onEnter,
  children,
  ...aria
}: DialogProps) {
  // A busy dialog ignores all three ways out; Escape is still consumed so it cannot close
  // the panel underneath.
  const close = busy ? () => {} : onClose;
  // The dialog owns the scroll region, so it owns the edge fade. Hooks run before the early return.
  const scrollRef = useScrollFade<HTMLDivElement>();
  // Escape / Android Back = onClose. A caller's own layered Escape registers later and wins.
  const isTop = useEscClose(open, close);
  useEnterToConfirm(open && !busy, isTop, onEnter);
  const focusRef = useDialogFocus(open, isTop, panelRef);
  // A popup over another lifts its scrim and panel above it (Overlay.tsx).
  const depth = useOverlayDepth(open);
  // On a phone the panel hugs its content instead of using the fixed desktop caps and `fill`,
  // which leave blank space on tall screens.
  const narrow = useNarrowViewport();
  // Tighter padding and nearly full width on a phone.

  if (!open) return null;

  return createPortal(
    <>
      <Scrim layer={layer} depth={depth} onClick={close} className={dimOnly ? 'layer-scrim--dim-only' : ''} />
      {/* The wrapper centres and stacks; pointer-events-none lets outside clicks reach the Scrim. */}
      <div
        className={`fixed inset-0 flex items-center justify-center ${narrow ? 'p-2' : 'p-4'} pointer-events-none`}
        // The Android app does not shrink the page for the keyboard, so lift the popup above it.
        style={{ zIndex: CONTENT_Z[layer] + stackLift(depth), ...(narrow ? { paddingBottom: 'calc(0.5rem + var(--kb-offset, 0px))' } : {}) }}
      >
        <OverlayPanel
          ref={focusRef}
          // Focusable by script only: where the keyboard starts.
          tabIndex={-1}
          layer={layer}
          destructive={destructive}
          role="dialog"
          aria-modal={true}
          aria-label={title ?? aria['aria-label']}
          className={`w-full flex flex-col overflow-hidden pointer-events-auto focus:outline-none ${className}`.trim()}
          style={{
            position: 'relative',
            zIndex: 'auto',
            // A prompt stays small on a phone.
            maxWidth: narrow && size !== 'prompt' ? '100%' : DIALOG_WIDTHS[size],
            maxHeight: narrow ? 'calc(100dvh - 1rem - var(--kb-offset, 0px))' : DIALOG_MAX_HEIGHTS[size],
            // Desktop only: on a phone it leaves a blank bottom.
            ...(fill && !narrow ? { height: DIALOG_MAX_HEIGHTS[size] } : {}),
          }}
        >
          {screen && <ScreenMark name={screen} />}
          {title && (
            // h2, so section labels (h3) read as children.
            <div className={`dialog-header flex items-center justify-between shrink-0 ${narrow ? 'min-h-12 px-3 py-2' : 'min-h-14 px-4 py-3'}`}>
              <div className="flex items-center gap-2 min-w-0">
                {onBack && <DialogBackButton onClick={onBack} />}
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-fg line-clamp-2 break-words">{title}</h2>
                  {subtitle && <p className="text-3xs text-fg-muted mt-0.5">{subtitle}</p>}
                </div>
              </div>
              <div className="flex items-center gap-1">
                {headerActions}
                <CloseButton onClick={close} disabled={busy} label={closeLabel ?? (title.startsWith('Close') ? 'Close' : `Close ${title}`)} />
              </div>
            </div>
          )}
          {scrollBody ? (
            // scroll-mask on every body. min-h-0 lets this flex-1 body shrink and scroll. `dialog-scroll`
            // is a marker other code and tests find.
            <div ref={scrollRef} className={`scroll-mask${title ? ' dialog-scroll' : ''} relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden scrollbar-none`}>
              <div className={narrow ? 'px-3 py-3 space-y-3' : 'px-4 py-4 space-y-4'}>{children}</div>
            </div>
          ) : (
            children
          )}
          {/* No line above the footer: the body's fade is the edge. */}
          {scrollBody && footer && <div className={`dialog-footer shrink-0 ${narrow ? 'px-3 pb-3' : 'px-4 pb-4'}`}>{footer}</div>}
        </OverlayPanel>
      </div>
    </>,
    document.body,
  );
}
