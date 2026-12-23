import type { CopyPickerOption } from '../state/chat-types';
import { CloseButton } from './ui';

// Picker for /copy when a turn has several copyable parts. Copies via navigator.clipboard: terminal clipboard
// escapes are unreliable, especially on Android.

interface Props {
  id: string;
  options: CopyPickerOption[];
  onCopy: (content: string, label: string) => void;
  onDismiss: () => void;
}

export default function CopyPicker({ options, onCopy, onDismiss }: Props) {
  return (
    <div className="flex justify-start px-4 py-1">
      <div className="max-w-[85%] w-full bg-inset border border-edge-dim rounded-2xl rounded-bl-sm px-4 py-3">
        <div className="flex items-center justify-between mb-2">
          <div className="text-xs font-medium text-fg-muted">
            Copy to clipboard
          </div>
          <CloseButton onClick={onDismiss} label="Cancel copy" />
        </div>
        <div className="space-y-1.5">
          {options.map((opt) => (
            <button
              key={opt.id}
              onClick={() => onCopy(opt.content, opt.label)}
              className="w-full text-left px-3 py-2 rounded-lg bg-panel hover:bg-well border border-edge-dim transition-colors"
            >
              <div className="text-sm text-fg font-medium">{opt.label}</div>
              {opt.preview && (
                <div className="text-xs text-fg-muted mt-0.5 truncate font-mono">{opt.preview}</div>
              )}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
