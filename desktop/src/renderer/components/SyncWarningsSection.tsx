// Backup & sync → Warnings: one notice per problem, with its fix inside it.
import type { Dispatch, SetStateAction } from 'react';
import type { SyncWarning } from '../../main/sync-state';
import { isSyncAlarm } from '../state/sync-display-state';
import { Button, Callout, SectionLabel } from './ui';

/** `openDetails` (which raw error outputs are unfolded) is the popup's, so it survives a visit to the wizard. */
export function SyncWarningsSection({ warnings, openDetails, setOpenDetails, onDismiss, onFix }: {
  warnings: SyncWarning[];
  openDetails: Record<string, boolean>;
  setOpenDetails: Dispatch<SetStateAction<Record<string, boolean>>>;
  onDismiss: (code: string) => void;
  onFix: (w: SyncWarning) => void;
}) {
  return (
    <div>
      <SectionLabel className="mb-2">Warnings</SectionLabel>
      {/* WHY Callout with actions (fix batch 2, 2026-09-26 — design guide
          "Status and notices", decisions.md P-2): each warning is the one
          tinted notice box, title in its colour, text grey, and its buttons
          INSIDE it at the right. It was a hand-rolled tinted card with a
          bare "Show error details" triangle and Fix/Dismiss at the LEFT.
          Order: outlined buttons first, the filled fix last (far right). */}
      <div className="space-y-1.5">
        {warnings.map((w) => {
          const detailsKey = `${w.code}:${w.backendId ?? ''}`;
          const detailsOpen = !!openDetails[detailsKey];
          const hasDetails = w.code === 'UNKNOWN' && !!w.stderr;
          const actions = (hasDetails || w.dismissible || w.fixAction) ? (
            <>
              {hasDetails && (
                <Button
                  variant="secondary"
                  size="sm"
                  aria-expanded={detailsOpen}
                  onClick={() => setOpenDetails((m) => ({ ...m, [detailsKey]: !detailsOpen }))}
                >
                  {detailsOpen ? 'Hide details' : 'Show details'}
                </Button>
              )}
              {w.dismissible && (
                <Button variant="secondary" size="sm" onClick={() => onDismiss(w.code)}>
                  Dismiss
                </Button>
              )}
              {w.fixAction && (
                <Button size="sm" onClick={() => onFix(w)}>
                  {w.fixAction.label}
                </Button>
              )}
            </>
          ) : undefined;
          return (
            <Callout
              key={detailsKey}
              tone={isSyncAlarm(w) ? 'danger' : w.level === 'danger' ? 'info' : 'warning'} // never set up: calm, not red (isSyncAlarm)
              // WHY 'below' only for the four backup-settings notices (Destin, backup-fixes deck U-3..U-6: "put dismiss /
              // button at bottom right"): the words run full width and the button sits at the bottom right. Every other
              // warning keeps the side-by-side default. Callout already offered this option; nothing shared changed.
              // WHY an exact list, not "starts with CONFIG_": CONFIG_MISSING (the backup tool's own config warning) shares
              // the prefix and was never part of that request, so a prefix test quietly restyled it too.
              actionsPlacement={['CONFIG_RESTORED', 'CONFIG_SALVAGED', 'CONFIG_DAMAGED', 'CONFIG_WRITE_FAILED'].includes(w.code) ? 'below' : 'right'}
              title={w.title}
              actions={actions}
            >
              {w.body}
              {/* Raw stderr for UNKNOWN-code warnings, where it helps diagnose. */}
              {hasDetails && detailsOpen && (
                <pre className="mt-1.5 p-2 bg-inset rounded text-3xs whitespace-pre-wrap font-mono text-fg-dim">
                  {w.stderr}
                </pre>
              )}
            </Callout>
          );
        })}
      </div>
    </div>
  );
}
