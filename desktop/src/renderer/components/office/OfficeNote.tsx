// What Save As, export, print or recovery last said about an open document. Good news is a quiet line that fades;
// a failure is a red box that stays until dismissed or the next try.
import { Callout, Tooltip } from '../ui';
import { clearNote, type OfficeSaveState } from './office-store';

export function OfficeNote({ path, state, className = '' }: { path: string; state: OfficeSaveState; className?: string }) {
  // A failed save has its own strip, with more to say.
  if (state.phase === 'failed' || !state.note) return null;
  if (state.noteFailed) {
    return <Callout tone="danger" role="alert" compact className={className} onDismiss={() => clearNote(path)}>{state.note}</Callout>;
  }
  return (
    <Tooltip text={state.note}>
      <span className={`text-2xs text-fg-muted truncate ${className}`.trim()} role="status">{state.note}</span>
    </Tooltip>
  );
}
