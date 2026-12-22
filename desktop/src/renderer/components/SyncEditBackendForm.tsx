// Backup & sync → Edit settings: rename one backup; the rest of its settings are shown read-only.
import { useState } from 'react';
import { Button, TextInput } from './ui';
import { BACKEND_CONFIG_DISPLAY, type BackendInstanceStatus } from './sync-backup-types';

/**
 * D1: header, back and scroll body come from the Dialog this renders inside.
 * SyncPanel derives the title from the same `editingId` that selects this view,
 * so the two cannot disagree about which backend you are editing.
 */
export function SyncEditBackendForm({
  backend, onSave,
}: {
  backend: BackendInstanceStatus | null;
  // Must include Promise<void>: the only caller passes an async handler and handleSave
  // awaits it to keep the saving spinner up until the write lands. Typed bare `=> void`
  // this read as "'await' has no effect", inviting someone to delete the await — which
  // would drop setSaving(false) back to synchronous and end the spinner early.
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
          {/* Shared FIELD surface (spec change 20). The visible label above isn't
              wired up with htmlFor, so aria-label gives it the same name. Left as a
              plain field rather than an InputGroup: its Save button sits at the very
              bottom of the form, below the read-only config rows — a footer action,
              not a field action (spec §11.9 excludes that shape). */}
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

        {/* The old faded "cursor-wait" saving fill is gone — the primitive's plain
            disabled state covers it for now, and a dedicated `busy` state lands later
            with the spinner work (spec decision 72). The label still says "Saving...". */}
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
