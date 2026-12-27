import React from 'react';
import { Callout, CALLOUT_DANGER_SURFACE } from './Callout';
import BrailleSpinner from '../BrailleSpinner';
import { Button } from './Button';
import { triggerTip } from '../guide/tips';

/**
 * Loading / empty / error: [mark] message [action]. Braille spinner = working, no mark =
 * empty, red notice box = failed. `block` for lists and panes, `inline` inside sections.
 */

type StateVariant = 'block' | 'inline';

export type LoadingStateProps = {
  /** Always name it: "Loading sessions…". */
  what: string;
  /** Name the real operation ("Installing", "Waiting for"); "Loading" is wrong for those. */
  verb?: string;
  variant?: StateVariant;
  className?: string;
};

export function LoadingState({ what, verb = 'Loading', variant = 'block', className = '' }: LoadingStateProps) {
  const block = variant === 'block';
  return (
    <div
      className={[
        block
          ? 'flex items-center justify-center gap-2 py-8 text-sm text-fg-muted'
          : 'flex items-center gap-2 px-1 text-2xs text-fg-muted',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <BrailleSpinner size={block ? 'sm' : 'xs'} />
      <span>{verb} {what}…</span>
    </div>
  );
}

export type EmptyStateProps = {
  message: React.ReactNode;
  action?: { label: string; onClick: () => void };
  /** A second way out of equal standing, drawn under `action`. */
  secondAction?: { label: string; onClick: () => void };
  variant?: StateVariant;
  className?: string;
};

export function EmptyState({ message, action, secondAction, variant = 'block', className = '' }: EmptyStateProps) {
  const block = variant === 'block';
  return (
    <div
      className={[
        block ? 'flex flex-col items-center gap-2 py-8' : 'flex items-center gap-3 px-1',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <span className={block ? 'text-sm text-fg-muted text-center' : 'text-2xs text-fg-muted'}>
        {message}
      </span>
      {action && (
        <Button variant="secondary" size="sm" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
      {secondAction && (
        <Button variant="secondary" size="sm" onClick={secondAction.onClick}>
          {secondAction.label}
        </Button>
      )}
    </div>
  );
}

type ErrorStateCommon = {
  /** Layout only: 'general' stacks, 'recoverable' is a row; defaults from the text shape. */
  mode?: 'recoverable' | 'general';
  variant?: StateVariant;
  className?: string;
  onRetry?: () => void;
  onReportBug?: () => void;
  onDiagnose?: () => void;
  /** Extra recovery choices, placed before the fixed ones. They do not satisfy "at least one action". */
  moreActions?: ReadonlyArray<{ label: string; onClick: () => void }>;
  /** Raw failure text, folded under "Details" inside the box. */
  details?: string;
  /** Disables every action while one is running. */
  busy?: boolean;
  /** `inline` with details: buttons stay on the text's row, Details folds under it. */
  detailsUnderRow?: boolean;
};

/**
 * A specific message, OR a title plus explainer. Never invent a cause
 * (docs/error-message-standards.md).
 */
type ErrorStateText =
  | { message: React.ReactNode; title?: never; explainer?: never }
  | { title: React.ReactNode; explainer: React.ReactNode; message?: never };

/** At least one of the three actions. */
type ErrorStateAction =
  | { onRetry: () => void }
  | { onReportBug: () => void }
  | { onDiagnose: () => void };

/**
 * Retry and report are independent props (a fault can be both). Zero actions or zero text is
 * refused by the type, pinned by @ts-expect-error in tests/error-state.test.tsx.
 */
export type ErrorStateProps = ErrorStateCommon & ErrorStateText & ErrorStateAction;

/**
 * The error is THE notice box (Callout, danger): colour in the box only, no red dot or
 * title. Every user-facing error is specific + Retry, or general + two actions.
 */
export function ErrorState(props: ErrorStateProps) {
  const general = (props.mode ?? ('title' in props ? 'general' : 'recoverable')) === 'general';
  // First general error = the moment to teach "Report bug" (tip).
  React.useEffect(() => { if (general) triggerTip('help'); }, [general]);

  // Fixed order for every caller: Report bug, Diagnose, then Retry last (right-hand end). The
  // filled button is the first supplied of Retry, Diagnose, Report bug. The label is "Try again".
  const primary = props.onRetry ? 'retry' : props.onDiagnose ? 'diagnose' : 'report';
  const actions = (
    <>
      {props.moreActions?.map((a) => (
        <Button key={a.label} variant="secondary" size="sm" onClick={a.onClick} disabled={props.busy}>{a.label}</Button>
      ))}
      {props.onReportBug && (
        <Button variant={primary === 'report' ? 'primary' : 'secondary'} size="sm" onClick={props.onReportBug} disabled={props.busy}>
          Report bug
        </Button>
      )}
      {props.onDiagnose && (
        <Button variant={primary === 'diagnose' ? 'primary' : 'secondary'} size="sm" onClick={props.onDiagnose} disabled={props.busy}>
          Diagnose with the assistant
        </Button>
      )}
      {props.onRetry && (
        <Button variant={primary === 'retry' ? 'primary' : 'secondary'} size="sm" onClick={props.onRetry} disabled={props.busy}>
          Try again
        </Button>
      )}
    </>
  );

  const body = props.explainer ?? props.message;
  if (general) {
    // A general error's buttons get their own line, bottom right.
    return (
      <Callout tone="danger" role="alert" className={props.className} title={props.title} actions={actions} actionsPlacement="below" details={props.details}>
        {body}
      </Callout>
    );
  }

  // `inline`: slim one-line box with buttons at the right. `block`: the full box.
  // Retry stays filled: an outline reads as dim on dark themes.
  const block = (props.variant ?? 'block') === 'block';
  return (
    <Callout tone="danger" role="alert" className={props.className} title={props.title} actions={actions} compact={!block} details={props.details} detailsUnderRow={props.detailsUnderRow}>
      {body}
    </Callout>
  );
}

type ScreenErrorProps = {
  title: string;
  /** One plain sentence, no machine words. */
  message?: React.ReactNode;
  details?: string;
  onRetry: () => void;
  onReportBug?: () => void;
  busy?: boolean;
};

/** A whole screen whose one load failed: the same notice box, placed mid-screen. */
export function ScreenError({ title, message, details, onRetry, onReportBug, busy }: ScreenErrorProps) {
  return (
    // Fixed top gap, not vertical centring: its hosts are not all full height.
    <div className="w-full flex justify-center px-4 pt-24 pb-12">
      <Callout
        tone="danger"
        role="alert"
        className="w-full max-w-sm"
        title={title}
        details={details}
        actionsPlacement="below"
        actions={<>
          <Button variant="primary" className="w-full" onClick={onRetry} disabled={busy}>Try again</Button>
          {onReportBug && <Button variant="secondary" className="w-full" onClick={onReportBug} disabled={busy}>Report bug</Button>}
        </>}
      >
        {message}
      </Callout>
    </div>
  );
}

export type FieldErrorProps = {
  children: React.ReactNode;
  className?: string;
  /** A prop, not className: competing Tailwind sizes resolve by CSS order, not class order. */
  size?: '3xs' | '2xs';
  /** `p`/`div` when it is a block under a field: margins do not apply to an inline span. */
  as?: 'span' | 'p' | 'div';
};

/** Field error: the notice box in miniature; the colour is in the box, words stay grey. */
export function FieldError({ children, className = '', size = '3xs', as: Tag = 'span' }: FieldErrorProps) {
  // Literal class names: Tailwind cannot see interpolated ones.
  const sizeClass = size === '2xs' ? 'text-2xs' : 'text-3xs';
  return (
    <Tag className={`block ${sizeClass} text-fg-2 border ${CALLOUT_DANGER_SURFACE} rounded-md px-2 py-1 ${className}`.trim()} role="alert">
      {children}
    </Tag>
  );
}
