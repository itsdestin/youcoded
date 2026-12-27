// Office's "Versions" window: the kept copies of one file, each restorable. Shared by the Office page and
// the file panel.
import { useEffect, useState } from 'react';
import { Button, CARD_LEVEL_1, Dialog, EmptyState, ErrorState, LoadingState } from '../ui';
import type { OfficeBridge, OfficeFile, OfficeVersion } from '../../../shared/office-types';
import { formatVersionTime } from '../../utils/format-time';
import { flushOffice } from './office-store';

function officeBridge(): OfficeBridge | undefined {
  return window.claude?.office;
}

const REASON: Record<OfficeVersion['reason'], string> = {
  opened: 'When you opened it',
  autosave: 'Saved while you worked',
  'before-restore': 'Kept before a restore',
  assistant: 'Before the assistant changed it',
  'other-device': 'Before a change from another device',
};

const RESTORE_FAILED = "Office couldn't restore this version.";

export function VersionsDialog({ file, shown, onClose, onRestored }: {
  file: OfficeFile | null; shown: boolean; onClose: () => void; onRestored?: () => void;
}) {
  const [versions, setVersions] = useState<OfficeVersion[] | null>(null);
  // Unreadable list: offer Retry, never "no versions", which reads as the copies being gone.
  const [listFailed, setListFailed] = useState(false);
  // The version being restored (its button waits), and a restore's failure with what to retry.
  const [restoring, setRestoring] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ message: string; version: OfficeVersion } | null>(null);
  const [asked, setAsked] = useState(0);
  // Keyed on the path: a file panel hands over a new object on every redraw.
  const path = file?.path;
  useEffect(() => {
    setVersions(null);
    setListFailed(false);
    setFailed(null);
    if (!path) return;
    let current = true;
    officeBridge()?.versions(path).then(
      (list) => { if (current) setVersions(list); },
      () => { if (current) setListFailed(true); },
    );
    return () => { current = false; };
  }, [path, asked]);
  // Save first, so unwritten typing lands in the "Kept before a restore" copy. If it cannot be
  // saved, nothing is restored.
  const restore = async (v: OfficeVersion) => {
    if (!file || restoring) return;
    setRestoring(v.id);
    setFailed(null);
    try {
      const saved = await flushOffice(file.path);
      if (!saved.ok) { setFailed({ message: "Your latest changes couldn't be saved, so nothing was restored.", version: v }); return; }
      const r = await (officeBridge()?.restore(file.path, v.id) ?? Promise.resolve({ ok: false as const, message: RESTORE_FAILED }))
        .catch(() => ({ ok: false as const, message: RESTORE_FAILED }));
      if (r.ok) { onRestored?.(); onClose(); return; }
      setFailed({ message: r.message, version: v });
    } finally {
      setRestoring(null);
    }
  };
  return (
    // busy while restoring, so nothing is typed between the save and the restore.
    <Dialog open={file !== null && shown} onClose={onClose} busy={restoring !== null} title="Versions" subtitle={file?.name} size="panel" screen="office/versions">
      {/* One unlabelled card holds the explanation and the copies (a label would repeat the title). */}
      {failed && <ErrorState message={failed.message} onRetry={() => void restore(failed.version)} />}
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
      <p className="text-xs text-fg-muted">
        Office saves as you work and keeps a copy every few minutes. Restoring one keeps your current version too.
      </p>
      {listFailed && <ErrorState message="Office couldn't load the versions of this file." onRetry={() => setAsked((n) => n + 1)} />}
      {versions === null && !listFailed && <LoadingState what="versions" />}
      {versions && versions.length === 0 && <EmptyState message="No earlier versions yet." />}
      {versions && versions.length > 0 && (
        <div className="flex flex-col">
          <div className="flex items-center gap-3 h-11 px-2">
            <div className="min-w-0 flex-1">
              <div className="text-sm text-fg">Now</div>
              <div className="text-2xs text-fg-muted">The version you are editing</div>
            </div>
          </div>
          {versions.map((v) => (
            <div key={v.id} className="flex items-center gap-3 h-11 px-2 rounded-md hover:bg-inset">
              <div className="min-w-0 flex-1">
                <div className="text-sm text-fg">{formatVersionTime(v.at)}</div>
                <div className="text-2xs text-fg-muted">{REASON[v.reason]}</div>
              </div>
              <Button variant="secondary" size="sm" onClick={() => void restore(v)} disabled={restoring !== null}>
                {restoring === v.id ? 'Restoring…' : 'Restore'}
              </Button>
            </div>
          ))}
        </div>
      )}
      </div>
    </Dialog>
  );
}
