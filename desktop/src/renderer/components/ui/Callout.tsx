import React from 'react';
import { ChevronDown } from './ChevronDown';
import { FoldRow } from './FoldRow';
import { CloseButton } from './CloseButton';

/**
 * THE notice box for every warning, error and info: one geometry, three tones (info, warning,
 * danger). Its buttons go INSIDE it at the right; StatusStrip is only for a running state.
 * Colour lives in the tint and border only: title and body are the normal text colours
 * (pinned by callout-authority.test.tsx).
 */

type CalloutTone = 'info' | 'warning' | 'danger';

/** Exported so FieldError (states.tsx) is the same box in miniature. */
export const CALLOUT_DANGER_SURFACE = 'bg-destructive/10 border-destructive/50';

const TONE: Record<CalloutTone, { surface: string; body: string; title: string }> = {
  info: { surface: 'bg-accent/10 border-accent/25', body: 'text-fg-2', title: 'text-fg' },
  // Status colours are hardcoded by rule; amber text is unreadable on light themes, so never
  // colour the words.
  warning: { surface: 'bg-amber-500/10 border-amber-500/25', body: 'text-fg-2', title: 'text-fg' },
  // Danger is tokenised (`destructive`) so packs can restyle it. Words stay normal
  // (callout-authority.test.tsx).
  danger: { surface: CALLOUT_DANGER_SURFACE, body: 'text-fg-2', title: 'text-fg' },
};

/**
 * The same box on the accent colour (a sent bubble), where page tints read wrong: fill mixed
 * from the bubble's colour, words in its text colour (globals.css `.notice-on-accent`).
 */
const ON_ACCENT_TONE: Record<CalloutTone, { surface: string; body: string; title: string }> = {
  info: { surface: 'notice-on-accent border-on-accent/45', body: 'text-on-accent', title: 'text-on-accent' },
  warning: { surface: 'notice-on-accent notice-on-accent--warning', body: 'text-on-accent', title: 'text-on-accent' },
  danger: { surface: 'notice-on-accent notice-on-accent--danger', body: 'text-on-accent', title: 'text-on-accent' },
};

export type CalloutProps = {
  tone?: CalloutTone;
  /** Optional bold lead-in line. */
  title?: React.ReactNode;
  className?: string;
  /** Collapse to the title line; needs `title`. */
  collapsible?: boolean;
  /**
   * Buttons inside the box at the right: outlined first, the filled main action last. They wrap
   * below when too narrow.
   */
  actions?: React.ReactNode;
  /** 'below': words full width, buttons on their own line bottom right. */
  actionsPlacement?: 'right' | 'below';
  /** One short line beside its buttons, in a slim box. */
  compact?: boolean;
  /** Optional for a title-only notice. */
  children?: React.ReactNode;
  /** On the box itself, so ErrorState can announce without a wrapper div. */
  role?: 'alert' | 'status';
  /** Raw failure text, folded under "Details" inside the box. Blank draws nothing. */
  details?: string;
  /** `compact` only: an ✕ that hides the notice. */
  onDismiss?: () => void;
  /** 'on-accent': drawn from ON_ACCENT_TONE. */
  surface?: 'page' | 'on-accent';
  /** `compact` with details: the buttons stay on the text's row and Details folds under it (the mesh start failure, his choice). */
  detailsUnderRow?: boolean;
};

// `data-parts-agree`: shoot checks the buttons in a marked row have equal height.
export function Callout({ tone = 'info', title, className = '', collapsible = false, actions, actionsPlacement = 'right', compact = false, children, role, details, onDismiss, surface = 'page', detailsUnderRow = false }: CalloutProps) {
  const t = (surface === 'on-accent' ? ON_ACCENT_TONE : TONE)[tone];
  const fold = details?.trim() ? (
    <FoldRow className="mt-2" title="Details">
      <p className="text-2xs text-fg-2 font-mono break-all">{details}</p>
    </FoldRow>
  ) : null;
  if (collapsible && title) {
    return (
      <details role={role} className={`group rounded-lg p-3 border ${t.surface} ${className}`.trim()}>
        {/* Arrow on the right instead of the native triangle. */}
        <summary className={`flex items-center justify-between gap-2 list-none [&::-webkit-details-marker]:hidden text-xs font-medium cursor-pointer select-none ${t.title}`}>
          <span className="min-w-0">{title}</span>
          <ChevronDown className="w-3 h-3 shrink-0 text-fg-muted transition-transform group-open:rotate-180" strokeWidth={2.5} />
        </summary>
        {children && <div className={`text-xs mt-1.5 ${t.body}`}>{children}</div>}
        {actions && <div data-parts-agree="notice buttons" className="mt-2 flex flex-wrap items-center justify-end gap-2">{actions}</div>}
      </details>
    );
  }
  // <div>, not <p>: a body may carry block children, which would close a <p> early.
  const text = (
    <>
      {title && <div className={`text-xs font-medium ${children ? 'mb-0.5' : ''} ${t.title}`.trim()}>{title}</div>}
      {children && <div className={`text-xs ${t.body}`}>{children}</div>}
    </>
  );
  // Buttons always sit BELOW the Details fold.
  if (fold && actions && !(compact && detailsUnderRow)) {
    return (
      <div role={role} className={`rounded-lg ${compact ? 'px-2.5 py-1.5' : 'p-3'} border ${t.surface} ${className}`.trim()}>
        {text}
        {fold}
        <div data-parts-agree="notice buttons" className="mt-2 flex flex-wrap items-center justify-end gap-2">{actions}</div>
      </div>
    );
  }
  if (compact) {
    return (
      <div role={role} className={`rounded-lg px-2.5 py-1.5 border flex flex-wrap items-center gap-x-3 gap-y-1.5 ${t.surface} ${className}`.trim()}>
        {/* WHY no minimum width there: on a phone the short words and two buttons must still share one row */}
        <div className={`flex-1 ${detailsUnderRow ? 'min-w-20' : 'min-w-40'}`}>{text}</div>
        {actions && <div data-parts-agree="notice buttons" className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">{actions}</div>}
        {onDismiss && <CloseButton size="icon-sm" label="Dismiss" onClick={onDismiss} className="ml-auto shrink-0 -mr-1" />}
        {fold && <div className="basis-full">{fold}</div>}
      </div>
    );
  }
  if (!actions) {
    return <div role={role} className={`rounded-lg p-3 border ${t.surface} ${className}`.trim()}>{text}{fold}</div>;
  }
  if (actionsPlacement === 'below') {
    return (
      <div role={role} className={`rounded-lg p-3 border ${t.surface} ${className}`.trim()}>
        {text}
        <div data-parts-agree="notice buttons" className="mt-2 flex flex-wrap items-center justify-end gap-2">{actions}</div>
        {fold}
      </div>
    );
  }
  return (
    <div role={role} className={`rounded-lg p-3 border ${t.surface} ${className}`.trim()}>
      {/* Buttons drop to their own line on a phone rather than squeeze the text. items-start only
          with title AND body; otherwise centre, or a one-line notice looks misaligned. */}
      <div className={`flex flex-wrap ${title && children ? 'items-start' : 'items-center'} gap-x-3 gap-y-2`}>
        <div className="flex-1 min-w-48">{text}</div>
        <div data-parts-agree="notice buttons" className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">{actions}</div>
      </div>
      {fold}
    </div>
  );
}
