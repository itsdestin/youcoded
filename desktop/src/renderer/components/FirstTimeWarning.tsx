// The first-time warning dialog and its gate hook. A caller wraps the ACTION in `gate(proceed)`, so Cancel and ✕
// leave the control where it was. Copy and the acknowledged flag live in first-time-warnings.ts.

import React, { useCallback, useRef, useState, type ReactNode } from 'react';
import { Button, ConsentRow, Dialog, OneJobCard, OneJobText, Tooltip } from './ui';
import { memoWhileClosed } from './memo-while-closed';
import {
  hasAcknowledged,
  markAcknowledged,
  WARNING_COPY,
  type WarningKind,
} from './first-time-warnings';

export interface FirstTimeWarningProps {
  kind: WarningKind;
  open: boolean;
  /** Replaces the kind's paragraphs where they depend on the computer. */
  body?: ReactNode[];
  /** 3 inside a layer-3 popup, or it draws underneath. */
  layer?: 2 | 3;
  /** The setup page's own colours, as this draws outside that page. */
  className?: string;
  onCancel: () => void;
  onContinue: () => void;
}

function FirstTimeWarningImpl({ kind, open, body, layer, className, onCancel, onContinue }: FirstTimeWarningProps) {
  const copy = WARNING_COPY[kind];
  const [checked, setChecked] = useState(false);
  // Reset on close, so consent is given on the attempt that goes through.
  const close = (then: () => void) => {
    setChecked(false);
    then();
  };
  const needsConsent = Boolean(copy.checkbox);
  const canContinue = !needsConsent || checked;

  return (
    // "panel": at prompt width the titles truncate.
    <Dialog open={open} onClose={() => close(onCancel)} title={copy.title} size="panel" layer={layer} className={className} screen={`chat/first-time-warning/${kind}`}>
      <OneJobCard actions={<>
        <Tooltip text={canContinue ? '' : 'Tick the box to continue'}>
          <Button variant="primary" disabled={!canContinue} onClick={() => close(onContinue)}>
            {copy.continueLabel}
          </Button>
        </Tooltip>
        <Button variant="secondary" onClick={() => close(onCancel)}>
          Cancel
        </Button>
      </>}>
        <OneJobText>
          {(body ?? copy.body).map((paragraph, i) => (
            <React.Fragment key={i}>
              <p>{paragraph}</p>
              {i === 0 && copy.bullets && (
                <ul className="list-disc pl-4 space-y-1">
                  {copy.bullets.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              )}
            </React.Fragment>
          ))}
        </OneJobText>
        {copy.checkbox && (
          <ConsentRow checked={checked} onChange={setChecked}>
            {copy.checkbox}
          </ConsentRow>
        )}
      </OneJobCard>
    </Dialog>
  );
}

// The shell keeps this mounted in several places; see memo-while-closed.ts.
export const FirstTimeWarning = memoWhileClosed(FirstTimeWarningImpl);

export interface FirstTimeGateOptions {
  onShow?: () => void;
  /** Runs on close by either path, BEFORE `proceed`. */
  onSettle?: () => void;
  layer?: 2 | 3;
}

/**
 * `declined` runs on Cancel and ✕. `onShow`/`onSettle` exist for SessionStrip's new-session popover: it sits above
 * every Dialog and counts clicks in one as outside, so it hides while the warning is up.
 */
export function useFirstTimeGate(kind: WarningKind, options: FirstTimeGateOptions = {}): {
  gate: (proceed: () => void, declined?: () => void) => void;
  dialog: ReactNode;
} {
  const [open, setOpen] = useState(false);
  // Refs, not state: only the handlers read these, and `gate` stays stable.
  const pending = useRef<{ proceed: () => void; declined?: () => void } | null>(null);
  const opts = useRef(options);
  opts.current = options;

  const gate = useCallback((proceed: () => void, declined?: () => void) => {
    if (hasAcknowledged(kind)) {
      proceed();
      return;
    }
    pending.current = { proceed, ...(declined ? { declined } : {}) };
    setOpen(true);
    opts.current.onShow?.();
  }, [kind]);

  const onCancel = useCallback(() => {
    const declined = pending.current?.declined;
    pending.current = null;
    setOpen(false);
    opts.current.onSettle?.();
    declined?.();
  }, []);

  const onContinue = useCallback(() => {
    // Mark first: if `proceed` throws, the person has still agreed.
    markAcknowledged(kind);
    const proceed = pending.current?.proceed;
    pending.current = null;
    setOpen(false);
    opts.current.onSettle?.();
    proceed?.();
  }, [kind]);

  const dialog = <FirstTimeWarning kind={kind} open={open} layer={options.layer} onCancel={onCancel} onContinue={onContinue} />;
  return { gate, dialog };
}
