import { Button } from './Button';
import { Pill } from './Pill';
import { SettingRow } from './SettingRow';

/**
 * One kept version of something (a file, a document, a plugin, a theme, a page): when, why, and its button.
 * Shaped to fit every version list; only FileVersionsDialog uses it so far.
 */
export function VersionRow({ title, description, action = 'Restore', busyLabel = 'Restoring…', busy = false, disabled = false, onAction, unavailable }: {
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: string;
  busyLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  /** Absent: the row is a fact with nothing to press. */
  onAction?: () => void;
  /** Why it has no button, as a status pill in the button's place. */
  unavailable?: string;
}) {
  return (
    <SettingRow variant="item" title={title} description={description}
      control={unavailable ? <Pill tone="neutral" className="shrink-0">{unavailable}</Pill>
        : onAction ? <Button variant="secondary" size="sm" className="shrink-0" onClick={onAction} disabled={disabled}>{busy ? busyLabel : action}</Button>
          : undefined} />
  );
}
