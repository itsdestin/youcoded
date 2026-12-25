// The synced device list: the "Devices" tab inside Backup & sync.
import { useState, useCallback, useRef } from 'react';
import { useEscClose } from '../hooks/use-esc-close';
import { Button, CARD_LEVEL_2, ErrorState, FieldError, TextInput } from './ui';
import { deviceActivityLabel } from './device-activity-label';
import { Tooltip } from './ui';

function platformLabel(p: string): string {
  switch (p) {
    case 'win32': return 'Windows';
    case 'darwin': return 'macOS';
    case 'linux': return 'Linux';
    // Android phones join the same registry.
    case 'android': return 'Android';
    default: return p || '';
  }
}

// Plain text only, no status glyphs. SyncPopup owns fetching and rename.
export interface DeviceRow {
  schemaVersion: number;
  id: string;
  name: string;
  platform: string;
  lastSeen: number;
  updatedAt: number;
  // Matched by machineId (per machine), NOT the per-install deviceId.
  self: boolean;
}

export function DevicesTab({ devices, loadFailed, onReload, onRename, onRemove, syncInProgress, lastSyncByDevice, lastSyncEpoch }: { devices: DeviceRow[] | null; loadFailed?: boolean; onReload?: () => void; onRename: (id: string, name: string) => void; onRemove: (id: string) => Promise<string | null>; syncInProgress: boolean; lastSyncByDevice?: Record<string, number>; lastSyncEpoch: number | null }) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  // Removal is recoverable (a live device re-registers), so a plain inline confirm.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [removeNote, setRemoveNote] = useState<{ id: string; text: string } | null>(null);

  const confirmRemove = useCallback(async (id: string) => {
    setConfirmingId(null);
    setRemoveNote(null);
    const failure = await onRemove(id);
    if (failure) setRemoveNote({ id, text: failure });
  }, [onRemove]);

  // Registered with the app's Escape listener, which takes the key before any input sees it and would
  // otherwise close the whole popup. The ref stops the closing field's blur saving the dropped name.
  const dropRename = useRef(false);
  useEscClose(editingId !== null || confirmingId !== null, () => {
    dropRename.current = true;
    setEditingId(null);
    setConfirmingId(null);
  });

  const commitRename = useCallback((id: string) => {
    if (dropRename.current) return;
    const name = draft.trim();
    setEditingId(null);
    if (!name) return;
    const current = devices?.find(d => d.id === id);
    if (current && current.name === name) return;
    onRename(id, name);
  }, [draft, devices, onRename]);

  // A failed read says so: "No devices yet" would claim the list is empty.
  if (loadFailed && onReload && !devices?.length) {
    return <ErrorState variant="inline" message={'Couldn\u2019t load your devices.'} onRetry={onReload} />;
  }

  // null = not loaded; [] = loaded and empty.
  if (devices !== null && devices.length === 0) {
    return <p className="text-2xs text-fg-muted">No devices yet — they appear here once sync has run.</p>;
  }

  return (
    <ul className={`${CARD_LEVEL_2} p-1.5 space-y-0.5`}>
      {(devices ?? []).map(d => {
        const plat = platformLabel(d.platform);
        // lastSyncByDevice is keyed by machineId (`d.id`). Self uses the local lastSyncEpoch (SECONDS): the SyncHub never
        // echoes a device's own signal, so its map entry goes stale.
        const lastSyncAt = d.self
          ? (lastSyncEpoch != null ? lastSyncEpoch * 1000 : null)
          : (lastSyncByDevice?.[d.id] ?? null);
        const activity = deviceActivityLabel({
          isSelf: d.self,
          syncInProgress,
          lastSyncAt,
          gitLastSeen: d.lastSeen,
        }, Date.now());
        const right = plat ? `${plat} · ${activity}` : activity;
        return (
          <li key={d.id}>
            {/* At phone width the name gets its own line. */}
            <div className="flex items-center justify-between gap-2 px-1 py-1 max-sm:flex-col max-sm:items-start max-sm:gap-0">
              <div className="min-w-0 flex items-center gap-1.5 max-sm:w-full">
                {editingId === d.id ? (
                  /* min-w-0 lets the input shrink in the row. */
                  <TextInput
                    size="sm"
                    value={draft}
                    autoFocus
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') commitRename(d.id); }}
                    onBlur={() => commitRename(d.id)}
                    aria-label={`Rename ${d.name}`}
                    className="min-w-0"
                  />
                ) : (
                  <Tooltip text="Click to rename this device">
                    <button
                      type="button"
                      onClick={() => { dropRename.current = false; setEditingId(d.id); setDraft(d.name); }}
                      className="text-xs text-fg-2 hover:text-fg truncate text-left"
                    >
                      {d.name}
                    </button>
                  </Tooltip>
                )}
                {d.self && <span className="text-3xs text-fg-muted shrink-0">(this device)</span>}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-3xs text-fg-muted">{right}</span>
                {/* No Remove for self: the next launch re-creates the row. */}
                {!d.self && confirmingId !== d.id && (
                  <button
                    type="button"
                    onClick={() => { setConfirmingId(d.id); setRemoveNote(null); }}
                    aria-label={`Remove ${d.name}`}
                    className="text-3xs text-fg-muted hover:text-fg"
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
            {confirmingId === d.id && (
              <div className={`mt-1.5 space-y-2 ${CARD_LEVEL_2} p-2.5`}>
                <p className="text-2xs text-fg-dim leading-relaxed">
                  Remove {d.name}? It stops being listed here. If this device syncs again, it comes back.
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => setConfirmingId(null)}
                    aria-label={`Keep ${d.name}`}
                    className="flex-1"
                  >
                    Cancel
                  </Button>
                  {/* autoFocus: the trigger just unmounted, so focus would fall to <body>. */}
                  <Button
                    variant="danger-outline"
                    type="button"
                    autoFocus
                    onClick={() => void confirmRemove(d.id)}
                    aria-label={`Confirm removing ${d.name}`}
                    className="flex-1"
                  >
                    Remove
                  </Button>
                </div>
              </div>
            )}
            {removeNote?.id === d.id && (
              <FieldError as="p" className="mt-1">{removeNote.text}</FieldError>
            )}
          </li>
        );
      })}
    </ul>
  );
}

