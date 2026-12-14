// AgyStartError — the existing <ErrorState> for an Antigravity chat that would not start, with the buttons the code allows.
// No new visual: ErrorState draws the red notice box; Try again / Report bug are its own actions (docs/error-message-standards.md).
import React, { useState } from 'react';
import { ErrorState } from './ui/states';
import { BugReportPopup } from './development/BugReportPopup';
import type { AgyErrorCopy } from '../utils/agy-error-copy';

export function AgyStartError({ copy, onRetry, variant = 'inline' }: { copy: AgyErrorCopy; onRetry?: () => void; variant?: 'block' | 'inline' }) {
  const [reporting, setReporting] = useState(false);
  const retry = copy.canRetry ? onRetry : undefined;
  // WHY the fallback: ErrorState refuses an error with no action; a code that cannot be retried or reported still gets Report bug.
  const report = copy.canReport || !retry ? () => setReporting(true) : undefined;
  const actions = retry ? { onRetry: retry, ...(report ? { onReportBug: report } : {}) } : { onReportBug: () => setReporting(true) };
  return (
    <>
      <ErrorState variant={variant} message={copy.message} details={copy.details} {...actions} />
      {reporting && <BugReportPopup open onClose={() => setReporting(false)} context={{ surface: 'Starting an Antigravity chat' }} />}
    </>
  );
}
