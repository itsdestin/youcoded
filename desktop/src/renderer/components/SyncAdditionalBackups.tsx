// Backup & sync → Additional backups: the Drive / iCloud copies — their rows, menu, uploads and removal.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useScreenOpen } from '../shoot-mode';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { plainMessage } from '../utils/ipc-error';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';
import { BackupLogo } from './BackupLogo';
import { BackupTypePicker } from './BackupTypePicker';
import { backupTypeOffered, backupEntryNotice, backupEntryText, onOwnPhone } from './backup-availability';
import { additionalBackupsSummary, timeAgo } from './sync-additional-summary';
import { BACKEND_LABELS, type SyncStatus } from './sync-backup-types';
import type { FailAction } from './use-sync-action-failure';
import { Badge, Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, Dialog, ErrorState, FoldRow, OneJobCard, OneJobText, Pill, SectionLabel, SettingRow, Toggle, Tooltip } from './ui';

/** Held by the popup: the wizard and the warnings start uploads too. */
export function useBackupActions({ status, refreshStatus, reloadLog, failAction, clearFailure }: {
  status: SyncStatus | null;
  refreshStatus: () => Promise<void>;
  reloadLog: () => Promise<void>;
  failAction: FailAction;
  clearFailure: () => void;
}) {
  const claude = (window as any).claude;
  const [syncing, setSyncing] = useState(false);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  // Try again must act on current state and never overlap a running action.
  const syncingRef = useRef(false);
  const toggleBusyRef = useRef(false);
  const additionalToggleRef = useRef<() => Promise<void>>(async () => {});
  // The toggle is derived from the backends; with none, this reveals the picker.
  const [additionalIntent, setAdditionalIntent] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<Record<string, string>>({});
  // Report bug does not apply to a skipped upload.
  const [uploadFailure, setUploadFailure] = useState<Record<string, { message: string; reportable: boolean }>>({});
  // Uploads the app queued behind another run (it runs them itself): what each row showed when queued, so
  // "waiting" ends as soon as the row moves.
  const [queued, setQueued] = useState<Record<string, { epoch: number | null; error: string | null }>>({});
  const statusRef = useRef(status);
  statusRef.current = status;
  useEffect(() => {
    setQueued(prev => {
      const all = Object.entries(prev);
      const still = all.filter(([id, at]) => {
        const b = status?.backends.find(x => x.id === id);
        return !b || (!b.syncing && (b.lastPushEpoch ?? null) === at.epoch && (b.lastError ?? null) === at.error);
      });
      return still.length === all.length ? prev : Object.fromEntries(still);
    });
  }, [status]);
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  useScreenOpen('settings/sync/remove-backend', () => setConfirmRemoveId(status?.backends[0]?.id ?? null));
  const handleForceSync = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const res = await claude.sync.force();
      if (res && res.success === false) failAction("Couldn't back up everything", res.error ? { message: res.error } : '', handleForceSync);
      else clearFailure();
      await refreshStatus();
      await reloadLog();
    } catch (e) { failAction("Couldn't back up everything", e, handleForceSync); }
    syncingRef.current = false;
    setSyncing(false);
  }, [claude, refreshStatus, failAction, clearFailure]);

  // A failed upload stays under its row until the next one; an empty reason means queued, not failed.
  const handlePushBackend = useCallback(async (id: string) => {
    setUploadFailure(prev => { if (!prev[id]) return prev; const n = { ...prev }; delete n[id]; return n; });
    setQueued(prev => { if (!prev[id]) return prev; const n = { ...prev }; delete n[id]; return n; });
    setActionFeedback(prev => ({ ...prev, [id]: 'uploading' }));
    const before = statusRef.current?.backends.find(b => b.id === id);
    let waiting = false;
    let failure: { message: string; reportable: boolean } | null = null;
    try {
      const result = await claude.sync.pushBackend(id);
      if (!result.success) {
        if (result.error) failure = { message: `Upload failed: ${plainMessage(result.error)}`, reportable: true };
        else waiting = true;
      }
    } catch {
      failure = { message: "Couldn't confirm the upload finished.", reportable: true };
    }
    // Separate, so a failed refresh cannot turn a finished upload into a failure.
    try { await refreshStatus(); } catch { /* the row keeps its last status */ }
    if (waiting) {
      setActionFeedback(prev => { const n = { ...prev }; delete n[id]; return n; });
      const at = { epoch: before?.lastPushEpoch ?? null, error: before?.lastError ?? null };
      setQueued(prev => ({ ...prev, [id]: at }));
      // The app gives up after about ten minutes without saying so: stop claiming it is waiting.
      setTimeout(() => setQueued(prev => { if (prev[id] !== at) return prev; const n = { ...prev }; delete n[id]; return n; }), 11 * 60_000);
      return;
    }
    if (failure) {
      const f = failure;
      setActionFeedback(prev => { const n = { ...prev }; delete n[id]; return n; });
      setUploadFailure(prev => ({ ...prev, [id]: f }));
      return;
    }
    setActionFeedback(prev => ({ ...prev, [id]: 'uploaded' }));
    setTimeout(() => setActionFeedback(prev => {
      if (prev[id] !== 'uploaded') return prev;
      const n = { ...prev }; delete n[id]; return n;
    }), 2000);
  }, [claude, refreshStatus]);


  const handleToggleSync = useCallback(async (id: string, syncEnabled: boolean) => {
    try {
      await claude.sync.updateBackend(id, { syncEnabled });
      clearFailure();
      await refreshStatus();
    } catch (e) { failAction(syncEnabled ? "Couldn't resume this backup" : "Couldn't pause this backup", e, () => { void handleToggleSync(id, syncEnabled); }); }
  }, [claude, refreshStatus, failAction, clearFailure]);

  const handleRemoveBackend = useCallback(async (id: string) => {
    try {
      await claude.sync.removeBackend(id);
      clearFailure();
      await refreshStatus();
    } catch (e) { failAction("Couldn't remove this backup", e, () => { void handleRemoveBackend(id); }); }
    setMenuOpenId(null);
  }, [claude, refreshStatus, failAction, clearFailure]);

  useEffect(() => {
    if (!menuOpenId) return;
    const handler = () => setMenuOpenId(null);
    const timer = setTimeout(() => document.addEventListener('click', handler), 0);
    return () => { clearTimeout(timer); document.removeEventListener('click', handler); };
  }, [menuOpenId]);

  // OFF pauses every active backend, ON resumes paused ones; none are removed.
  const runAdditionalToggle = useCallback(async () => {
    const list = status?.backends ?? [];
    const on = list.some(b => b.syncEnabled) || additionalIntent;
    // A rejection mid-loop can leave some changed, so refresh either way.
    const runAll = async (enabled: boolean) => {
      try {
        for (const b of list) if (enabled ? !b.syncEnabled : !!b.syncEnabled) await claude.sync.updateBackend(b.id, { syncEnabled: enabled });
        clearFailure();
        return true;
      } catch (e) { failAction("Couldn't change every backup. Some may have changed", e, () => { void additionalToggleRef.current(); }); return false; }
    };
    if (on) {
      if (await runAll(false)) setAdditionalIntent(false);
      await refreshStatus();
    } else if (list.length === 0) {
      setAdditionalIntent(true);
    } else {
      await runAll(true);
      await refreshStatus();
    }
  }, [status, additionalIntent, claude, refreshStatus, failAction, clearFailure]);
  const handleAdditionalToggle = useCallback(async () => {
    if (toggleBusyRef.current) return;
    toggleBusyRef.current = true;
    try { await runAdditionalToggle(); } finally { toggleBusyRef.current = false; }
  }, [runAdditionalToggle]);
  additionalToggleRef.current = handleAdditionalToggle; // Try again runs the latest one, on current state

  return {
    syncing, menuOpenId, setMenuOpenId, additionalIntent, actionFeedback, uploadFailure, queued, reportContext, setReportContext,
    confirmRemoveId, setConfirmRemoveId, handleForceSync, handlePushBackend, handleToggleSync, handleRemoveBackend,
    handleAdditionalToggle,
  };
}

export function SyncAdditionalBackups({ actions, status, onAdd, onEdit }: {
  actions: ReturnType<typeof useBackupActions>;
  status: SyncStatus | null;
  /** With a type it skips the type choice. */
  onAdd: (type?: 'drive' | 'github' | 'icloud') => void;
  onEdit: (backendId: string) => void;
}) {
  const claude = (window as any).claude;
  const narrow = useNarrowViewport();
  const {
    syncing, menuOpenId, setMenuOpenId, additionalIntent, actionFeedback, uploadFailure, queued, setReportContext,
    setConfirmRemoveId, handleForceSync, handlePushBackend, handleToggleSync, handleAdditionalToggle,
  } = actions;
  const list = status?.backends ?? [];
  const masterOn = list.some(b => b.syncEnabled) || additionalIntent;
  const pausedCount = list.filter(b => !b.syncEnabled).length;
  // On a phone, an entry that cannot copy does not count.
  const anyActive = list.some(b => b.syncEnabled && !(onOwnPhone() && backupEntryNotice(b.type)));
  const isOffline = (status?.warnings ?? []).some(w => w.code === 'OFFLINE');
  if (onOwnPhone() && list.length === 0) return null;

  const sub =
    masterOn && list.length === 0 ? 'Pick where the second copy goes' :
    masterOn ? 'A second copy on top of GitHub — it stays primary.' :
    list.length > 0 ? `${pausedCount} destination${pausedCount === 1 ? '' : 's'} paused` :
    'A second copy on top of GitHub — Drive or iCloud';

  // Folded on a phone, opening itself on a problem.
  const anyError = list.some(b => b.lastError != null) || Object.keys(uploadFailure).length > 0;
  const summary = additionalBackupsSummary(list, masterOn, anyError);
  const body = (<>
      <SettingRow
        variant="item"
        header
        title={<span className="flex items-center gap-2">Keep a second copy<Badge>Optional</Badge></span>}
        description={sub}
        control={
          <Toggle
            checked={masterOn}
            onChange={() => void handleAdditionalToggle()}
            title={masterOn ? 'Additional backups on — click to pause all' : 'Additional backups off — click to turn on'}
          />
        }
      />

      {list.length > 0 && (
        <div className="space-y-1.5">
          {list.map(b => {
            const isPending = b.syncEnabled && (b.lastError != null || isOffline);
            // `b.syncing` survives closing and reopening the panel.
            const copying = !!b.syncing && actionFeedback[b.id] !== 'uploaded';
            const inFlight = actionFeedback[b.id]?.includes('ing') || copying;
            const lightClass = inFlight ? 'bg-blue-400 animate-pulse'
              : b.lastError ? 'bg-red-500 ring-2 ring-red-500/25'
              : (b.syncEnabled && b.connected) ? 'bg-green-400 ring-2 ring-green-400/25'
              : 'bg-fg-muted/40';
            const failure = uploadFailure[b.id];
            const waiting = !!queued[b.id] && !actionFeedback[b.id] && !copying;
            // A backup this device cannot run is kept untouched and offers only Remove.
            const notice = backupEntryNotice(b.type);
            const unsupported = notice !== null;
            const noticeText = notice ? backupEntryText(notice) : null;
            return (
              <React.Fragment key={b.id}>
              <div className={CARD_LEVEL_2}>
              <div className="flex items-center gap-3 px-3 py-2.5">
                <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 bg-inset text-fg">
                  <BackupLogo type={b.type} size={16} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-fg font-medium truncate">{b.label}</div>
                  <div className="text-3xs text-fg-muted truncate">
                    {noticeText ? noticeText.status :
                     b.lastError ? b.lastError :
                     b.lastPushEpoch ? `Backed up ${timeAgo(b.lastPushEpoch)}` :
                     !b.syncEnabled ? 'Auto-backup paused' :
                     'Never backed up'}
                  </div>
                  {(isPending || waiting) && !actionFeedback[b.id] && !copying && (
                    <span className="text-4xs font-medium text-fg-muted">{waiting ? 'Waiting for the other backup to finish' : 'Changes pending upload'}</span>
                  )}
                </div>
                {/* The Pill replaces the status light, so a row never shows two statuses. */}
                {(actionFeedback[b.id] || copying) ? (
                  <Pill tone={actionFeedback[b.id] === 'uploaded' ? 'ok' : 'info'} dot>
                    {actionFeedback[b.id] === 'uploaded' ? 'Uploaded!' : 'Uploading...'}
                  </Pill>
                ) : waiting ? (
                  <Pill tone="info" dot>Waiting</Pill>
                ) : (
                  <div className={`w-2.5 h-2.5 rounded-full shrink-0 ${unsupported ? 'bg-fg-muted/40' : lightClass}`} />
                )}
                {/* No cog on an unsupported backup; its Remove is in the notice. */}
                {!unsupported && <div className="relative shrink-0">
                  <Tooltip text="Manage">
                    <button
                      onClick={(e) => { e.stopPropagation(); setMenuOpenId(menuOpenId === b.id ? null : b.id); }}
                      className="w-6 h-6 flex items-center justify-center rounded hover:bg-inset text-fg-muted"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                      </svg>
                    </button>
                  </Tooltip>
                  {menuOpenId === b.id && (
                    <div className="layer-surface absolute right-0 top-7 w-44 py-1" style={{ zIndex: 10 }} onClick={(e) => e.stopPropagation()}>
                      <MenuButton onClick={() => { handlePushBackend(b.id); setMenuOpenId(null); }}>Upload now</MenuButton>
                      <MenuButton onClick={() => { claude.sync.openFolder(b.id); setMenuOpenId(null); }}>Open folder</MenuButton>
                      <MenuButton onClick={() => { handleToggleSync(b.id, !b.syncEnabled); setMenuOpenId(null); }}>
                        {b.syncEnabled ? 'Pause auto-backup' : 'Resume auto-backup'}
                      </MenuButton>
                      <MenuButton onClick={() => { onEdit(b.id); setMenuOpenId(null); }}>Edit settings…</MenuButton>
                      <div className="border-t border-edge-dim my-1" />
                      <MenuButton danger onClick={() => { setConfirmRemoveId(b.id); setMenuOpenId(null); }}>Remove</MenuButton>
                    </div>
                  )}
                </div>}
              </div>
              {unsupported && (
                <div className="px-3 pb-2.5">
                  <Callout tone="warning" compact actions={
                    <Button size="sm" variant="secondary" onClick={() => setConfirmRemoveId(b.id)}>Remove</Button>
                  }>
                    {noticeText?.body}
                  </Callout>
                </div>
              )}
              </div>
              {failure && (
                <ErrorState
                  variant="inline"
                  message={failure.message}
                  onRetry={() => handlePushBackend(b.id)}
                  onReportBug={failure.reportable
                    ? () => setReportContext({ surface: `Backup & sync → ${b.label}`, error: failure.message })
                    : undefined}
                />
              )}
              </React.Fragment>
            );
          })}
        </div>
      )}

      {masterOn && list.length === 0 && <BackupTypePicker onPick={onAdd} />}

      {list.length > 0 && (
        <div className="space-y-1.5">
          {(backupTypeOffered('drive') || backupTypeOffered('icloud')) && <Button
            variant="secondary"
            onClick={() => onAdd()}
            className="w-full"
          >
            ＋ Add a backup
          </Button>}
          {anyActive && (
            <Button
              variant="secondary"
              onClick={handleForceSync}
              disabled={syncing}
              className="w-full"
            >
              {syncing || status?.syncInProgress ? 'Backing up…' : 'Back up all now'}
            </Button>
          )}
        </div>
      )}
  </>);
  if (narrow) return <FoldRow title="Additional backups" description={summary} defaultOpen={anyError}><div className="space-y-1.5">{body}</div></FoldRow>;
  return (<div>
    <SectionLabel className="mb-2">Additional backups</SectionLabel>
    <div className={`${CARD_LEVEL_1} p-3 space-y-1.5`}>{body}</div></div>
  );
}

export function SyncBackupDialogs({ actions, status }: { actions: ReturnType<typeof useBackupActions>; status: SyncStatus | null }) {
  const { confirmRemoveId, setConfirmRemoveId, handleRemoveBackend, reportContext, setReportContext } = actions;
  return (
    <>
      {confirmRemoveId && (() => {
        const target = status?.backends.find(b => b.id === confirmRemoveId);
        return target ? (
          <ConfirmDialog
            title="Remove backup?"
            message={<>Remove <strong>{target.label}</strong>? This disconnects this backup destination. Your backed-up data in {BACKEND_LABELS[target.type]} won't be deleted &mdash; you can reconnect later.</>}
            confirmLabel="Remove"
            onConfirm={() => { handleRemoveBackend(confirmRemoveId); setConfirmRemoveId(null); }}
            onCancel={() => setConfirmRemoveId(null)}
          />
        ) : null;
      })()}

      <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />
    </>
  );
}

function MenuButton({ children, onClick, danger }: { children: React.ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      className={`w-full text-left px-3 py-1.5 text-2xs transition-colors ${
        danger ? 'text-red-400 hover:bg-red-500/10' : 'text-fg hover:bg-inset'
      }`}
    >
      {children}
    </button>
  );
}

function ConfirmDialog({
  title, message, confirmLabel, onConfirm, onCancel,
}: {
  title: string;
  message: React.ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return createPortal(
    <>
      <Dialog
        open
        onClose={onCancel}
        layer={3}
        destructive
        size="panel"
        title={title}
        screen="settings/sync/remove-backend"
      >
        <OneJobCard actions={<>
          <Button variant="danger" onClick={onConfirm}>{confirmLabel}</Button>
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
        </>}>
          <OneJobText><p>{message}</p></OneJobText>
        </OneJobCard>
      </Dialog>
    </>,
    document.body,
  );
}
