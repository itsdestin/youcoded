// "Earlier versions" of a file the YouCoded assistant changed, with Restore. Laid out like Office's
// Versions dialog (office/OfficeView.tsx).
import { useEffect, useState } from 'react';
import { Button, CARD_LEVEL_1, Dialog, EmptyState, ErrorState, LoadingState } from '../ui';
import type { FileRestoreResult, FileVersion, FileVersionList } from '../../../shared/artifacts/file-versions-types';
import { formatVersionTime } from '../../utils/format-time';
import { formatBytes } from '../../../shared/format-bytes';
import { confirmMessage } from './edit-permission';
import { deviceNoun } from '../../platform';
import { BugReportPopup } from '../development/BugReportPopup';

const RESTORE_FAILED = "YouCoded couldn't restore this version.";

function why(v: FileVersion): string {
  if (v.reason === 'before-restore') return 'Kept before a restore';
  if (v.reason === 'other-device') return 'Before a change from another device';
  if (v.reason === 'deleted') return v.chatName ? `Before the chat “${v.chatName}” ran a delete command` : 'Before a delete command';
  return v.chatName ? `Before the chat “${v.chatName}” changed it` : 'Before the assistant changed it';
}

export function FileVersionsDialog({ open, onClose, projectRoot, artifactId, fileName, onRestored }: {
  open: boolean; onClose: () => void; projectRoot: string; artifactId: string; fileName: string; onRestored: () => void;
}) {
  const [list, setList] = useState<Extract<FileVersionList, { ok: true }> | null>(null);
  // Unreadable list: offer Try again, never "none", which reads as the copies being gone.
  const [listFailed, setListFailed] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ message: string; version: FileVersion } | null>(null);
  const [asked, setAsked] = useState(0);
  const [reporting, setReporting] = useState(false);
  useEffect(() => {
    setList(null);
    setListFailed(false);
    setFailed(null);
    if (!open) return;
    let current = true;
    window.claude.artifacts.versions(projectRoot, artifactId).then(
      (r) => { if (!current) return; if (r?.ok) setList(r); else setListFailed(true); },
      () => { if (current) setListFailed(true); },
    );
    return () => { current = false; };
  }, [open, projectRoot, artifactId, asked]);

  const missing = list?.missing === true;

  const ask = (v: FileVersion, confirmed?: boolean): Promise<FileRestoreResult> =>
    window.claude.artifacts.restoreVersion(projectRoot, artifactId, v.id, confirmed)
      .catch(() => ({ ok: false as const, message: RESTORE_FAILED }));

  const restore = async (v: FileVersion) => {
    if (restoring) return;
    setRestoring(v.id);
    setFailed(null);
    try {
      let r = await ask(v);
      // A settings or .env file asks first, as Edit does.
      if (!r.ok && 'needsConfirm' in r) {
        if (!window.confirm(confirmMessage(r.path, 'Restore'))) return;
        r = await ask(v, true);
      }
      if (r.ok) { onClose(); onRestored(); return; }
      setFailed({ message: 'message' in r ? r.message : RESTORE_FAILED, version: v });
    } finally {
      setRestoring(null);
    }
  };

  const verb = missing ? 'Recreate' : 'Restore';
  // Only a copy taken at the delete is the file as it was; anything else predates its last change.
  const asDeleted = list?.versions.find((v) => !v.tooLarge)?.reason === 'deleted';
  return (
    <>
    {/* Beside the dialog, not inside it: its blurred panel would trap a second window. */}
    {reporting && <BugReportPopup open onClose={() => setReporting(false)} context={{ surface: 'Earlier versions', error: RESTORE_FAILED }} />}
    <Dialog open={open} onClose={onClose} busy={restoring !== null} title="Earlier versions" subtitle={fileName} size="panel" screen="chat/files/versions">
      {/* The one message with no known cause also offers Report bug. */}
      {failed && <ErrorState message={failed.message} onRetry={() => void restore(failed.version)}
        onReportBug={failed.message === RESTORE_FAILED ? () => setReporting(true) : undefined} />}
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        <p className="text-xs text-fg-muted">
          When YouCoded's assistant changes a file, or a change arrives from another of your devices, the old copy is kept on
          this {deviceNoun()} for 30 days. Changes made by
          Claude Code or other apps aren't kept, and from a command only the files it deletes. Restoring keeps your current
          version too.
        </p>
        {missing && list.versions.length > 0 && (
          <p className="text-xs text-fg">
            This file has been moved or deleted. {asDeleted ? 'Recreate puts it back where it was.'
              : 'Recreate brings back an older version, from before the last change.'}
          </p>
        )}
        {listFailed && <ErrorState message="Couldn't load the earlier versions of this file." onRetry={() => setAsked((n) => n + 1)} />}
        {list === null && !listFailed && <LoadingState what="versions" />}
        {list && list.versions.length === 0 && (
          <EmptyState message={list.excluded ? 'Copies are never kept of files that hold passwords or keys.' : 'No earlier versions yet.'} />
        )}
        {list && list.versions.length > 0 && (
          <div className="flex flex-col">
            {!missing && (
              <div className="flex items-center gap-3 h-11 px-2">
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-fg">Now</div>
                  <div className="text-2xs text-fg-muted">The file as it is</div>
                </div>
              </div>
            )}
            {list.versions.map((v) => (
              <div key={v.id} className="flex items-center gap-3 min-h-11 py-1 px-2 rounded-md hover:bg-inset">
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-fg">{formatVersionTime(v.at)}</div>
                  <div className="text-2xs text-fg-muted line-clamp-2 break-words">{why(v)}</div>
                  {v.tooLarge && <div className="text-2xs text-fg-muted">Too large to keep ({formatBytes(v.bytes)})</div>}
                </div>
                {!v.tooLarge && (
                  <Button variant="secondary" size="sm" onClick={() => void restore(v)} disabled={restoring !== null}>
                    {restoring === v.id ? 'Restoring…' : verb}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
    </>
  );
}
