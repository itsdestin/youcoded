// NoticeBand: the one band a notice is drawn in, shared by ChatNoticeStrip and ScreenNotice.
// Order: words, Dismiss, outlined buttons, filled main button rightmost.
import type { ReactNode } from 'react';
import { StatusStrip } from './ui/StatusStrip';
import { Button } from './ui/Button';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';

export interface NoticeBandAction {
  label: string;
  onClick: () => void;
  /** The one filled button, drawn last (rightmost). */
  primary?: boolean;
}

export function NoticeBand({ tone, text, onDismiss, actions = [], className, mark }: {
  tone: 'warn' | 'error';
  text: ReactNode;
  /** Absent = no Dismiss button (a screen that has no way to close its notice). */
  onDismiss?: () => void;
  actions?: NoticeBandAction[];
  /** Classes for the wrapping element (each place the band sits has its own spacing). */
  className?: string;
  /** Anything drawn inside the wrapper before the band (the screen-picture marker). */
  mark?: ReactNode;
}) {
  // Phone: buttons on their own full-width line.
  const narrow = useNarrowViewport();
  const isError = tone === 'error';
  const hasButtons = !!onDismiss || actions.length > 0;
  // Filled button last, whatever the caller's order.
  const ordered = [...actions.filter((a) => !a.primary), ...actions.filter((a) => a.primary)];
  return (
    // Errors announce at once.
    <div className={className} role={isError ? 'alert' : 'status'} aria-live={isError ? 'assertive' : 'polite'}>
      {mark}
      <StatusStrip
        tone={tone}
        actionBelow={narrow}
        action={hasButtons ? (
          <span className={`flex items-center gap-1.5 ${narrow ? 'w-full' : 'shrink-0'}`}>
            {onDismiss && <Button variant="secondary" size="sm" className={narrow ? 'flex-1' : undefined} onClick={onDismiss}>Dismiss</Button>}
            {ordered.map((a) => (
              <Button key={a.label} variant={a.primary ? 'primary' : 'secondary'} size="sm" className={narrow ? 'flex-1' : undefined} onClick={a.onClick}>{a.label}</Button>
            ))}
          </span>
        ) : undefined}
      >
        {text}
      </StatusStrip>
    </div>
  );
}
