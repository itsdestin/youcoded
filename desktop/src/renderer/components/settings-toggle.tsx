//
// Its own file: popups outside Settings use it, and importing from the Settings screen would
// pull that screen into the phone's first download.
import { Toggle as UiToggle } from './ui';


export function Toggle({ enabled, onToggle, color = 'green', label, disabled }: { enabled: boolean; onToggle: () => void; color?: 'green' | 'red'; label?: string; disabled?: boolean }) {
  return (
    <UiToggle
      disabled={disabled}
      checked={enabled}
      onChange={() => onToggle()}
      tone={color === 'red' ? 'danger' : 'default'}
      // A <button> inside a <label> inherits no name, so pass the row text.
      aria-label={label}
    />
  );
}
