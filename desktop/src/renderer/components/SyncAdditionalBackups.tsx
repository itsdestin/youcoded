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

/** What can be done to the backups. Held by the popup: the wizard and the warnings start uploads too. */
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
  // For Try again: a retry must act on CURRENT state and never overlap an action that is already running.
  const syncingRef = useRef(false);
  const toggleBusyRef = useRef(false);
  const additionalToggleRef = useRef<() => Promise<void>>(async () => {});
  // Local "additional backups master intent". The derived master-on is
  // backends.some(syncEnabled), which can NEVER be true with zero backends — so this
  // lets the master toggle reveal the inline Drive/iCloud picker on an empty list
  // without persisting anything. Reset whenever the master is turned back off.
  const [additionalIntent, setAdditionalIntent] = useState(false);
  // Per-backend action feedback
  const [actionFeedback, setActionFeedback] = useState<Record<string, string>>({});
  // A failed upload per backend: the sentence to show, and whether Report bug applies (it does
  // not for a skipped upload — nothing went wrong, it simply hasn't run).
  const [uploadFailure, setUploadFailure] = useState<Record<string, { message: string; reportable: boolean }>>({});
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  // Confirmation dialog state
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  // photo-only build: the "Remove backup?" confirmation on the first backend row
  // (the default fixture's only backend, `drive-1`) — same fixture the row itself uses.
  useScreenOpen('settings/sync/remove-backend', () => setConfirmRemoveId(status?.backends[0]?.id ?? null));
  // Force sync all sync-enabled backends
  const handleForceSync = useCallback(async () => {
    if (syncingRef.current) return; // Try again cannot start a second run while one is going
    syncingRef.current = true;
    setSyncing(true);
    try {
      const res = await claude.sync.force();
      // `force` answers { success:false, error } instead of throwing; it used to be dropped here.
      if (res && res.success === false) failAction("Couldn't back up everything", res.error ? { message: res.error } : '', handleForceSync);
      else clearFailure();
      await refreshStatus();
      await reloadLog();
    } catch (e) { failAction("Couldn't back up everything", e, handleForceSync); }
    syncingRef.current = false;
    setSyncing(false);
  }, [claude, refreshStatus, failAction, clearFailure]);

  // Per-backend actions
  // WHY (Destin, batch 1 deck E-1 then E-1b): a bare "Error" that vanished after two seconds
  // told the user nothing, and every error state must offer an action. A failure is now a full
  // error block under its row — Retry always, Report bug whenever the cause is not known — and
  // stays until the next upload; only a success clears itself. An empty reason means the upload
  // was skipped (another backup held the lock), and no answer at all is "couldn't confirm",
  // never a guessed failure.
  const handlePushBackend = useCallback(async (id: string) => {
    setUploadFailure(prev => { if (!prev[id]) return prev; const n = { ...prev }; delete n[id]; return n; });
    setActionFeedback(prev => ({ ...prev, [id]: 'uploading' }));
    let failure: { message: string; reportable: boolean } | null = null;
    try {
      const result = await claude.sync.pushBackend(id);
      if (!result.success) {
        failure = result.error
          ? { message: `Upload failed: ${plainMessage(result.error)}`, reportable: true }
          : { message: "Upload hasn't run yet — try again in a moment.", reportable: false };
      }
    } catch {
      failure = { message: "Couldn't confirm the upload finished.", reportable: true };
    }
    // Refreshed separately, so a failed refresh can't turn a finished upload into a failure.
    try { await refreshStatus(); } catch { /* the row keeps its last status */ }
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

  // handlePullBackend ("Download now") was removed in sync-legacy-demolition —
  // the pull path is gone. Only the "Upload now" backup action remains.

  const handleToggleSync = useCallback(async (id: string, syncEnabled: boolean) => {
    try {
      await claude.sync.updateBackend(id, { syncEnabled });
      clearFailure(); // a later success replaces an older failure notice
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

  // Close overflow menu on outside click
  useEffect(() => {
    if (!menuOpenId) return;
    const handler = () => setMenuOpenId(null);
    const timer = setTimeout(() => document.addEventListener('click', handler), 0);
    return () => { clearTimeout(timer); document.removeEventListener('click', handler); };
  }, [menuOpenId]);

  // Additional-backups master toggle. WHY: there is no dedicated "additional backups
  // enabled" flag yet (deferred follow-up) — the master state is DERIVED from whether
  // ANY backend has syncEnabled. So the toggle maps to: OFF -> pause every active
  // backend, ON -> resume every paused backend. Non-destructive (never removes a
  // backend). With zero backends, turning ON just reveals the inline picker
  // (additionalIntent) — actually adding a backend is what persists anything.
  const runAdditionalToggle = useCallback(async () => {
    const list = status?.backends ?? [];
    const on = list.some(b => b.syncEnabled) || additionalIntent;
    // A rejection mid-loop used to escape as an unhandled error, leaving some backups changed and some not with no word.
    // The status refresh runs either way so the rows show what really happened; Try again re-runs the toggle.
    const runAll = async (enabled: boolean) => {
      try {
        for (const b of list) if (enabled ? !b.syncEnabled : !!b.syncEnabled) await claude.sync.updateBackend(b.id, { syncEnabled: enabled });
        clearFailure();
        return true;
      } catch (e) { failAction("Couldn't change every backup. Some may have changed", e, () => { void additionalToggleRef.current(); }); return false; }
    };
    if (on) {
      // Turn OFF: pause all currently-active backends and drop the picker intent.
      if (await runAll(false)) setAdditionalIntent(false);
      await refreshStatus();
    } else if (list.length === 0) {
      // Turn ON with nothing connected: reveal the inline Drive/iCloud picker.
      setAdditionalIntent(true);
    } else {
      // Turn ON with paused backends: resume them all.
      await runAll(true);
      await refreshStatus();
    }
  }, [status, additionalIntent, claude, refreshStatus, failAction, clearFailure]);
  const handleAdditionalToggle = useCallback(async () => {
    if (toggleBusyRef.current) return; // a second tap (or Try again) while it is running does nothing
    toggleBusyRef.current = true;
    try { await runAdditionalToggle(); } finally { toggleBusyRef.current = false; }
  }, [runAdditionalToggle]);
  additionalToggleRef.current = handleAdditionalToggle; // Try again always runs the latest one, on current state

  return {
    syncing, menuOpenId, setMenuOpenId, additionalIntent, actionFeedback, uploadFailure, reportContext, setReportContext,
    confirmRemoveId, setConfirmRemoveId, handleForceSync, handlePushBackend, handleToggleSync, handleRemoveBackend,
    handleAdditionalToggle,
  };
}

export function SyncAdditionalBackups({ actions, status, onAdd, onEdit }: {
  actions: ReturnType<typeof useBackupActions>;
  status: SyncStatus | null;
  /** Open the setup wizard: with a type it skips the type choice. */
  onAdd: (type?: 'drive' | 'github' | 'icloud') => void;
  onEdit: (backendId: string) => void;
}) {
  const claude = (window as any).claude;
  const narrow = useNarrowViewport();
  const {
    syncing, menuOpenId, setMenuOpenId, additionalIntent, actionFeedback, uploadFailure, setReportContext,
    setConfirmRemoveId, handleForceSync, handlePushBackend, handleToggleSync, handleAdditionalToggle,
  } = actions;
  const list = status?.backends ?? [];
  const masterOn = list.some(b => b.syncEnabled) || additionalIntent;
  const pausedCount = list.filter(b => !b.syncEnabled).length;
  // On a phone an entry that cannot copy anything does not count: "Back up all now" would do nothing.
  const anyActive = list.some(b => b.syncEnabled && !(onOwnPhone() && backupEntryNotice(b.type)));
  const isOffline = (status?.warnings ?? []).some(w => w.code === 'OFFLINE');
  // WHY (backup fixes 2026-11-18): on a phone running its own backend no kind of second copy can be
  // started, so with nothing already saved this card would be a switch that leads nowhere.
  if (onOwnPhone() && list.length === 0) return null;

  const sub =
    masterOn && list.length === 0 ? 'Pick where the second copy goes' :
    masterOn ? 'A second copy on top of GitHub — it stays primary.' :
    list.length > 0 ? `${pausedCount} destination${pausedCount === 1 ? '' : 's'} paused` :
    'A second copy on top of GitHub — Drive or iCloud';

  // Card-levels trial: fix batch 1 went flat here to kill a box-
  // inside-box bug, leaving no first-level card at all, unlike every
  // sibling here. Now ONE level-1 card; destinations are level-2.
  // WHY its own label (nothing-bare-2#N2-5, Destin: "additional backups now
  // appear to be under main backups"): once the first card has a label,
  // every card on the page needs one, or the next reads as filed under it.
  // WHY folded on a phone (density-review D-4): the tallest section, set up once, pushed this popup past one
  // screen. The row summarises it and opens itself on a problem, so a failure is never hidden behind it.
  const anyError = list.some(b => b.lastError != null) || Object.keys(uploadFailure).length > 0;
  const summary = additionalBackupsSummary(list, masterOn, anyError);
  const body = (<>
      {/* WHY `header` (Destin, 2026-09-28): this row IS the card's header —
          a boxed row here read as a card inside the card. */}
      <SettingRow
        variant="item"
        header
        title={<span className="flex items-center gap-2">Keep a second copy<Badge>Optional</Badge></span>}
        description={sub}
        control={
          // Shared Toggle (spec changes 15/16) — same 36x20 geometry, but the
          // on-state is the theme accent instead of hardcoded green-600.
          // handleAdditionalToggle derives the direction itself from the
          // backend list, so the `next` value it's handed is ignored.
          <Toggle
            checked={masterOn}
            onChange={() => void handleAdditionalToggle()}
            title={masterOn ? 'Additional backups on — click to pause all' : 'Additional backups off — click to turn on'}
          />
        }
      />

      {/* Backend rows — shown whenever any exist (paused ones kept visible).
          Each is a LEVEL-2 box; red/green is a status TINT on that shape,
          not a fourth card. space-y-1.5: the guide's 6px between rows. */}
      {list.length > 0 && (
        <div className="space-y-1.5">
          {list.map(b => {
            // Pending = sync-enabled backend that can't currently push (offline or errored).
            const isPending = b.syncEnabled && (b.lastError != null || isOffline);
            // A copy is running when this panel started one OR the backend says so (survives closing and reopening the panel).
            const copying = !!b.syncing && actionFeedback[b.id] !== 'uploaded';
            const inFlight = actionFeedback[b.id]?.includes('ing') || copying;
            // Status light: blue in-flight / red error / green healthy / gray paused-or-disconnected.
            const lightClass = inFlight ? 'bg-blue-400 animate-pulse'
              : b.lastError ? 'bg-red-500 ring-2 ring-red-500/25'
              : (b.syncEnabled && b.connected) ? 'bg-green-400 ring-2 ring-green-400/25'
              : 'bg-fg-muted/40';
            const failure = uploadFailure[b.id];
            // A GitHub backup set up before it was removed (small-fixes-2), or a Google Drive
            // backup on a phone (backup fixes 2026-11-18 — a phone has no tool to run it):
            // kept and shown honestly — its settings and what is already on GitHub / Drive are
            // never touched — with Remove inside a notice ("Problem on a list item").
            const notice = backupEntryNotice(b.type);
            const unsupported = notice !== null;
            const noticeText = notice ? backupEntryText(notice) : null;
            return (
              <React.Fragment key={b.id}>
              {/* WHY always the plain nested box (nothing-bare-3#N3-2, Destin: "styled more
                  like typical second level cards"): the status light already carries
                  green/red; a tinted box per state made it a one-off look. */}
              {/* The row's box holds its own notice (guide "A notice about one thing sits
                  inside that thing" — Local models' interrupted download), so it is a column. */}
              <div className={CARD_LEVEL_2}>
              <div className="flex items-center gap-3 px-3 py-2.5">
                {/* Type icon */}
                <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 bg-inset text-fg">
                  <BackupLogo type={b.type} size={16} />
                </div>
                {/* Name + detail */}
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-fg font-medium truncate">{b.label}</div>
                  <div className="text-3xs text-fg-muted truncate">
                    {noticeText ? noticeText.status :
                     b.lastError ? b.lastError :
                     b.lastPushEpoch ? `Backed up ${timeAgo(b.lastPushEpoch)}` :
                     !b.syncEnabled ? 'Auto-backup paused' :
                     'Never backed up'}
                  </div>
                  {/* WHY plain text, not amber/blue/green (guide:
                      no coloured body text for messages; matches
                      the status light above, which already
                      carries the state). */}
                  {isPending && !actionFeedback[b.id] && !copying && (
                    <span className="text-4xs font-medium text-fg-muted">Changes pending upload</span>
                  )}
                </div>
                {/* WHY a status pill at the top right instead of bare text under the name (Destin, backup-fixes
                    deck U-1: "this should be a standard status indicator ... at the top right of the google drive
                    box"): the shared Pill (dot + word, tint carries the colour) is the same one Subagents rows and
                    the friends panel use. It REPLACES the status light while a copy runs or has just finished, so
                    the row never shows two statuses at once; the light returns afterwards. Wording unchanged. */}
                {(actionFeedback[b.id] || copying) ? (
                  <Pill tone={actionFeedback[b.id] === 'uploaded' ? 'ok' : 'info'} dot>
                    {actionFeedback[b.id] === 'uploaded' ? 'Uploaded!' : 'Uploading...'}
                  </Pill>
                ) : (
                  /* Status light (state at a glance) — controls moved into the cog menu. */
                  <div className={`w-2.5 h-2.5 rounded-full shrink-0 ${unsupported ? 'bg-fg-muted/40' : lightClass}`} />
                )}
                {/* Cog menu (replaces the old ⋯ kebab + per-row on/off toggle). Not on an
                    unsupported GitHub backup: Upload now and the rest would do nothing;
                    its Remove sits in its notice below. */}
                {!unsupported && <div className="relative shrink-0">
                  <Tooltip text="Manage">
                    <button
                      onClick={(e) => { e.stopPropagation(); setMenuOpenId(menuOpenId === b.id ? null : b.id); }}
                      className="w-6 h-6 flex items-center justify-center rounded hover:bg-inset text-fg-muted"
                    >
                      {/* App settings gear (same SVG as HeaderBar). */}
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                      </svg>
                    </button>
                  </Tooltip>
                  {menuOpenId === b.id && (
                    /* Overflow menu — .layer-surface for theme-consistent look + glass. */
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

      {/* Inline picker — master on but nothing connected yet (initialType
          skips the type picker). Real Button now (card-levels trial). */}
      {masterOn && list.length === 0 && <BackupTypePicker onPick={onAdd} />}

      {/* Add-a-backup + compact "Back up all now" (replaces the standalone Back
          up now row; keeps handleForceSync's syncing state + label behavior). */}
      {list.length > 0 && (
        <div className="space-y-1.5">
          {/* WHY a plain outlined button, not dashed (fix batch 1,
              2026-09-24): design guide "Groups are flat … no
              dashed 'add' boxes — use a normal outlined full-width
              button." Was a `border-dashed` override on `secondary`
              (spec decision 64) — that exception is retired. */}
          {(backupTypeOffered('drive') || backupTypeOffered('icloud')) && <Button
            variant="secondary"
            onClick={() => onAdd()}
            // w-full only (fix batch 2): the same height as "Back up all
            // now" under it — two stacked follow-up buttons, one size.
            className="w-full"
          >
            ＋ Add a backup
          </Button>}
          {/* WHY a full-width outlined Button (fix batch 2 — decisions.md
              "Follow-up actions", settings-pieces#P-3; Destin named "back up
              all now button" in B1-6): never underlined text. */}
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

/** The two popups the backups open over Backup & sync: "Remove backup?" and Report bug for a failed upload. */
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

// L3 destructive confirmation.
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
    // Overlay layer L3 — destructive confirmations use OverlayPanel destructive variant.
    <>
      {/* The `confirmColor: 'red' | 'blue'` prop is gone. There was exactly one call
          site and it passed "red", so the whole blue branch — border, header tint,
          header text, and a `bg-blue-600 hover:bg-blue-500 text-white` confirm button
          — was unreachable. It was also one of the last hardcoded-blue survivors spec
          change 55 exists to kill, so it's deleted rather than migrated. This dialog
          is now unconditionally destructive, which is what it always rendered as. */}
      <Dialog
        open
        onClose={onCancel}
        layer={3}
        destructive
        size="panel"
        title={title}
        // Only call site is SyncPanel's "Remove backup?" — a literal name is
        // correct here rather than a prop, since nothing else renders this.
        screen="settings/sync/remove-backend"
      >
        {/* The hand-rolled tinted header is gone. Tranche 2 recorded the confirm
            cards as residue — "titling them is a copy decision, not a mechanical
            one" — but that is not true of THIS one: it already receives a
            `title` prop and was only passing it as an aria-label while drawing
            the visible heading itself. Dialog's `destructive` already tints the
            panel, so the header tint was saying the same thing twice. */}
        {/* WHY the shared one-job card (popup-cards-8#Q-2, Destin picked "Box them all": every small popup is the shared one-job card, the short ones too): the words and the stacked buttons, red
            on top (guide "Destructive confirm"), in one card at the other popups' width. */}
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
