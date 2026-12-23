import { useState } from 'react';
import { Button, TextInput } from './ui';
import { BACKEND_CONFIG_DISPLAY, type BackendInstanceStatus } from './sync-backup-types';

/** SyncPanel's Dialog supplies header, back and scroll body. */
export function SyncEditBackendForm({
  backend, onSave,
}: {
  backend: BackendInstanceStatus | null;
  // Promise<void> so handleSave keeps the spinner until the write lands.
  onSave: (updates: { label?: string }) => void | Promise<void>;
}) {
  const [label, setLabel] = useState(backend?.label ?? '');
  const [saving, setSaving] = useState(false);

  if (!backend) return null;

  const displayFields = BACKEND_CONFIG_DISPLAY[backend.type] || [];

  const handleSave = async () => {
    setSaving(true);
    // Only the label is editable; config changes need remove and re-add.
    await onSave({ label: label.trim() });
    setSaving(false);
  };

  return (
    <div className="space-y-4">
        <div>
          <label className="block text-3xs text-fg-muted mb-1">Name</label>
          {/* aria-label: the visible label is not wired with htmlFor. */}
          <TextInput
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            aria-label="Name"
            className="w-full"
          />
        </div>

        {/* Read-only so rclone remotes and repo URLs cannot be broken. */}
        {displayFields.map(field => (
          <div key={field.key}>
            <div className="text-3xs text-fg-muted mb-1">{field.label}</div>
            <div className="px-2 py-1.5 rounded-md bg-inset/30 border border-edge-dim text-xs text-fg-dim">
              {backend.config[field.key] || '(not set)'}
            </div>
          </div>
        ))}
        <div className="text-3xs text-fg-muted">
          To change these settings, remove this backup and add a new one.
        </div>

        <Button
          onClick={handleSave}
          disabled={!label.trim() || saving}
          className="px-6"
        >
          {saving ? 'Saving...' : 'Save'}
        </Button>
    </div>
  );
}
