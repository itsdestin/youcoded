// Backup & sync → Edit settings: rename one backup; the rest of its settings are shown read-only.
import { useState } from 'react';
import { Button, TextInput } from './ui';
import { BACKEND_CONFIG_DISPLAY, type BackendInstanceStatus } from './sync-backup-types';

/** Header, back and scroll body come from the Dialog around this. SyncPanel takes its title from the same
 * editingId. */
export function SyncEditBackendForm({
  backend, onSave,
}: {
  backend: BackendInstanceStatus | null;
  // Promise<void> so handleSave can await it and keep the saving spinner up until the write lands.
  onSave: (updates: { label?: string }) => void | Promise<void>;
}) {
  const [label, setLabel] = useState(backend?.label ?? '');
  const [saving, setSaving] = useState(false);

  if (!backend) return null;

  const displayFields = BACKEND_CONFIG_DISPLAY[backend.type] || [];

  const handleSave = async () => {
    setSaving(true);
    // Only the label is editable — config changes require remove + re-add
    await onSave({ label: label.trim() });
    setSaving(false);
  };

  return (
    <div className="space-y-4">
        <div>
          <label className="block text-3xs text-fg-muted mb-1">Name</label>
          {/* A plain field, not an InputGroup: Save is a form footer. aria-label because the label is not wired
              with htmlFor. */}
          <TextInput
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            aria-label="Name"
            className="w-full"
          />
        </div>

        {/* Config fields are read-only — prevents users from breaking rclone remotes or repo URLs */}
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
