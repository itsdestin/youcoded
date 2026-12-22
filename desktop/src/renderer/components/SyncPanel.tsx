/**
 * SyncPanel.tsx — Sync Management UI for YouCoded.
 *
 * V2 redesign: Supports multiple named backend instances with per-instance
 * sync/storage mode. Replaces the old 3-card grid with a dynamic instance
 * list, add-backend flow, per-backend overflow menu, and manual push/pull.
 *
 * This file is the Settings row and the popup's shell (which view is showing, the warnings' fixes); each
 * section of the popup is its own Sync*.tsx file.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { SyncWarning } from '../../main/sync-state';
import { deriveSettingsRowState, type SyncDisplayState } from '../state/sync-display-state';
import { Dialog, ErrorState, LoadingState, SettingRow, RowStatus } from './ui';
import SettingsExplainer, { InfoIconButton, type ExplainerSection } from './SettingsExplainer';
import SyncSetupWizard, { WizardHeaderContext, type WizardHeaderInfo } from './SyncSetupWizard';
import { reconnectDriveBackend } from './backup-availability';
import { useEscClose } from '../hooks/use-esc-close';
import { timeAgo } from './sync-additional-summary';
import ConnectGithubModal from './ConnectGithubModal';
import { latestUnresolvedError, deriveSyncBoxState, type SyncStatusData } from './sync-dot-state';
import { HANDOFF_EXPLANATION } from './takeover-dialog-copy';
import { useScreenOpen } from '../shoot-mode';
import { RemovedProjectsCard } from './RemovedProjectsCard';
import type { SyncStatus } from './sync-backup-types';
import { useSyncActionFailure } from './use-sync-action-failure';
import { SyncMainBackup, useMainBackup } from './SyncMainBackup';
import { SyncAdditionalBackups, SyncBackupDialogs, useBackupActions } from './SyncAdditionalBackups';
import { SyncWarningsSection } from './SyncWarningsSection';
import { SyncLogSection, useSyncLog } from './SyncLogSection';
import { SyncEditBackendForm as EditBackendForm } from './SyncEditBackendForm';

// --- Explainer content (updated for V2 multi-instance model) ---

// WHY these words (small-fixes-1): "your conversations, projects, and files" read as everything on
// the computer. Sync copies only ~/YouCoded's Personal + Projects (sync-spaces/managed-roots.ts);
// memory, instructions, skills and settings ride only the Drive/iCloud daily copy (sync-service.ts).
const SYNC_EXPLAINER: { intro: string; sections: ExplainerSection[] } = {
  intro:
    "YouCoded can keep two kinds of copy. Sync across devices is the main one: it copies the YouCoded folder in your home folder — your Personal folder, which holds your conversations, and each project in its Projects folder — to your own private GitHub, and keeps them the same on every device you use. Extra backups (Google Drive, iCloud) keep a daily copy on top of that. Folders anywhere else on your computer are not copied.",
  sections: [
    {
      heading: 'Cross-device backup & sync (the main one)',
      paragraphs: [
        "Turn this on and YouCoded copies your Personal folder and each project in YouCoded's Projects folder to private GitHub repositories — one per folder. That's your primary backup and the way your work follows you from computer to computer.",
        "Your assistant's memory, instructions, skills and settings are not part of this sync. Extra backups (below) copy those.",
        "It needs a GitHub connection (a one-time sign-in). Changes sync automatically in the background, usually within seconds.",
      ],
    },
    {
      heading: 'Spaces',
      bullets: [
        { term: 'Personal', text: 'Your conversations with their names and tags, your list of devices, your Pages, and any file you put in your Personal folder — carried to every device.' },
        { term: 'Projects', text: "Each project in YouCoded's Projects folder is its own space, kept in step across your devices. A project folder somewhere else on your computer is not copied." },
        { term: 'Never copied', text: 'Secret files (such as .env files and keys) and the folders programs rebuild themselves (such as node_modules).' },
        { term: 'Instant sync', text: '"Connected" means changes cross devices almost immediately. If it\'s reconnecting, changes still sync every couple of minutes.' },
      ],
    },
    {
      heading: 'Additional backups (optional)',
      paragraphs: [
        "You can add Google Drive or iCloud as a second, independent copy on top of GitHub — belt and suspenders. These don't replace GitHub; cross-device sync still needs it as the primary.",
        "Once a day each one copies the same YouCoded folders, plus your assistant's memory, instructions, your own skills and its settings, into a dated folder. They are copies to keep: nothing is brought back from them automatically.",
      ],
      bullets: [
        { term: 'Google Drive', text: 'Keeps a copy in a Drive folder. You can connect multiple Google accounts, each backing up independently.' },
        { term: 'iCloud', text: 'Keeps a copy in your iCloud Drive. Works on macOS and Windows (install iCloud for Windows).' },
        { term: 'Auto-backup toggle', text: 'Green = backing up automatically after changes. Off = paused; use the row menu\'s "Upload now" to back up by hand.' },
      ],
    },
    {
      heading: 'What the buttons do',
      bullets: [
        { term: 'Sync now', text: 'Pushes and pulls your synced spaces right away instead of waiting for the next automatic cycle.' },
        { term: 'Back up now', text: 'Forces an immediate copy to your additional backups (Drive/iCloud).' },
        { term: 'Upload now', text: 'Per-backup: push your local data up to that backup right now.' },
        { term: '+ Add a backup', text: 'Connect an extra Drive or iCloud copy.' },
      ],
    },
    {
      // WHY (lease-handoff deck Q-5, 2026-09-21): the only place handoff rules
      // appeared was the takeover dialog itself — mid-task. Destin chose a
      // short paragraph here over a full section.
      heading: 'Using the same conversation on two devices',
      paragraphs: [HANDOFF_EXPLANATION],
    },
    {
      heading: 'If something looks off',
      bullets: [
        { term: "Sync won't turn on", text: 'It needs GitHub. If you see a "GitHub CLI / not signed in" message, connect GitHub and try again.' },
        { term: '"No Internet Connection"', text: 'Check your WiFi or cellular and try again.' },
        // WHY: give a filename cue without promising a deleted file remains.
        { term: 'A conflict note appeared', text: 'Conflicting changes were saved in separate files. Look for “(from …)” in their names. They appear in the same folder as the affected file.' },
        { term: 'Something seems stuck', text: 'Open Sync log and look for ERROR or WARN lines.' },
      ],
    },
  ],
};

// --- Helpers ---


// Map the derived sync display state to a status-dot tailwind class.
// All three helpers keep the dot, label, and badge in lock-step — the old
// time-only derivation could read "Synced 3m ago" while the popup showed
// red warnings; routing everything through deriveSyncState prevents that.
function dotColorForState(state: SyncDisplayState): string {
  switch (state.kind) {
    case 'unconfigured': return 'bg-fg-muted/40';
    case 'syncing':      return 'bg-blue-400 animate-pulse';
    case 'failing':      return 'bg-red-500';
    case 'attention':    return 'bg-green-500';
    case 'synced':       return 'bg-green-500';
    case 'stale':        return 'bg-yellow-500';
    // Exhaustiveness: if a new SyncDisplayState kind is added, this assignment
    // fails at compile time — forces us to handle it here instead of silently
    // returning undefined at runtime.
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function primaryLabelForState(state: SyncDisplayState, loading: boolean): string {
  if (loading) return 'Loading...';
  switch (state.kind) {
    case 'unconfigured': return 'Not configured';
    case 'syncing':      return 'Syncing...';
    case 'failing':      return 'Sync failing';
    case 'attention':    return state.lastSyncEpoch ? `Last synced ${timeAgo(state.lastSyncEpoch)}` : 'Never synced';
    case 'synced':       return `Last synced ${timeAgo(state.lastSyncEpoch)}`;
    case 'stale':        return state.lastSyncEpoch ? `Last synced ${timeAgo(state.lastSyncEpoch)}` : 'Never synced';
    // Exhaustiveness: same guarantee as dotColorForState — adding a new
    // SyncDisplayState kind without updating this switch is a TS error.
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function badgeForState(state: SyncDisplayState): React.ReactNode {
  if (state.kind === 'failing') {
    return (
      // The count's words in the text colour, the state in the tint and outline (small-fixes-3#SF3-10).
      <span className="px-1.5 py-0.5 rounded-full border border-red-400/40 bg-red-400/15 text-fg-2 text-4xs font-medium shrink-0">
        {state.warningCount}
      </span>
    );
  }
  if (state.kind === 'attention') {
    return (
      <span className="px-1.5 py-0.5 rounded-full border border-amber-500/40 bg-amber-500/15 text-fg-2 text-4xs font-medium shrink-0">
        {state.warningCount}
      </span>
    );
  }
  // Every other current kind has no badge — enumerate them explicitly so a
  // new variant can't silently fall through to "no badge" without review.
  if (
    state.kind === 'unconfigured' ||
    state.kind === 'syncing' ||
    state.kind === 'synced' ||
    state.kind === 'stale'
  ) {
    return null;
  }
  // Exhaustiveness: if we reach here, SyncDisplayState grew a kind we forgot.
  // The `never` assignment fails at compile time — forces an update above.
  const _exhaustive: never = state;
  return _exhaustive;
}

// --- Main exported component ---

interface SyncSectionProps {
  autoOpen?: boolean;
  onAutoOpenHandled?: () => void;
}

export default function SyncSection({ autoOpen, onAutoOpenHandled }: SyncSectionProps) {
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/sync', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const popupRef = useRef<HTMLDivElement>(null);

  const loadStatus = useCallback(async () => {
    try {
      const s = await window.claude.sync.getStatus();
      setStatus(s);
    } catch {}
    setLoading(false);
  }, []);

  // Defer initial fetch until after SettingsPanel slide-in animation
  useEffect(() => {
    const timer = setTimeout(() => { loadStatus(); }, 350);
    return () => clearTimeout(timer);
  }, [loadStatus]);

  // Keep the compact row fresh: patch sync fields from the 10s status:data push
  // so "Last synced X ago" doesn't freeze on the value captured at mount.
  // (Full status still comes from getSyncStatus — status:data only has the
  // live-updating fields: lastSyncEpoch, syncInProgress, backupMeta, warnings.)
  useEffect(() => {
    const handler = window.claude?.on?.statusData?.((data: any) => {
      if (!data) return;
      setStatus(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          lastSyncEpoch: data.lastSyncEpoch ?? prev.lastSyncEpoch,
          syncInProgress: data.syncInProgress ?? prev.syncInProgress,
          backupMeta: data.backupMeta ?? prev.backupMeta,
          // Keep per-device recency live between full refetches (same pattern as
          // lastSyncEpoch). Absent on the push → keep the last-known map.
          lastSyncByDevice: data.lastSyncByDevice ?? prev.lastSyncByDevice,
          // Fix (2026-07-26): warnings drive the row's red "Sync failing" dot +
          // badge, and used to be frozen at the ONE mount-time getSyncStatus().
          // This component mounts with the APP (DesktopSettings renders
          // unconditionally inside the always-mounted settings drawer), so that
          // fetch lands ~35s before SyncService.runHealthCheck() finishes
          // rewriting .sync-warnings.json — the row captured the PREVIOUS
          // session's warnings and, with nothing else refetching them (the
          // popup's refreshStatus only auto-fires when the LEGACY .sync-marker
          // epoch advances, and that file doesn't exist on a spaces-only
          // install), stayed red for the whole app run while the popup two
          // clicks away read green off its own fresh fetch. buildStatusData
          // re-reads the warnings file every cycle, so the push is the
          // authoritative source — App.tsx's gear danger-dot already uses it.
          // `Array.isArray` not `??`: absent means "no news" (an older remote
          // host omits the field), empty array means "all clear".
          warnings: Array.isArray(data.syncWarnings) ? data.syncWarnings : prev.warnings,
        };
      });
    });
    return () => {
      if (handler) window.claude?.off?.('status:data', handler);
    };
  }, []);

  useEffect(() => {
    if (autoOpen && !open) {
      setOpen(true);
      onAutoOpenHandled?.();
    }
  }, [autoOpen, open, onAutoOpenHandled]);

  // Sync-spaces status for the compact row (2026-07-22 fix): the row used to
  // derive from the LEGACY rclone status alone — `hasBackends` counts only
  // Drive/iCloud backends — so a device running only the primary GitHub sync
  // (on and green in the popup) read "Not configured" with a gray dot.
  // Fetched on the same deferred schedule as the legacy status; kept fresh by
  // the engine's own event push (same subscription the popup uses).
  const [rowSpaces, setRowSpaces] = useState<any>(null);
  const loadRowSpaces = useCallback(async () => {
    const fn = window.claude?.syncSpaces?.status;
    if (typeof fn !== 'function') { setRowSpaces(null); return; }
    try { setRowSpaces(await fn()); } catch { setRowSpaces(null); }
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => { void loadRowSpaces(); }, 350);
    return () => clearTimeout(timer);
  }, [loadRowSpaces]);
  useEffect(() => {
    const off = window.claude?.syncSpaces?.onEvent?.(() => { void loadRowSpaces(); });
    return () => { off?.(); };
  }, [loadRowSpaces]);

  // Backend counts kept for the secondary "X synced / Y paused" caption.
  // Defensive ?. on inner fields: a malformed status payload without
  // `backends`/`warnings` must degrade to zero counts, not crash the panel.
  const syncCount = status?.backends?.filter(b => b.syncEnabled).length ?? 0;
  const storageCount = status?.backends?.filter(b => !b.syncEnabled).length ?? 0;

  // Single derivation: compact row dot + label + badge all flow from this
  // state. Severity-aware so the row can never read "Synced" while warnings
  // are active — across BOTH sync systems (deriveSettingsRowState). The
  // sync-spaces half rides the same pinned deriveSyncBoxState ladder the
  // popup's Sync box uses, so row and popup can never disagree.
  const rowBox = rowSpaces?.enabled
    ? deriveSyncBoxState({
        pendingEnable: false,
        enabled: true,
        hasError: !!latestUnresolvedError(rowSpaces as unknown as SyncStatusData | null),
        githubUnauthed: false, // only affects the DISABLED branch of the ladder
        spaces: (rowSpaces?.spaces ?? []) as SyncStatusData['spaces'],
        syncing: false,
      })
    : null;
  const rowLastSyncAt = ((rowSpaces?.spaces ?? []) as Array<{ lastSyncAt?: number | null }>)
    .reduce<number | null>((acc, s) => (s.lastSyncAt != null && (acc === null || s.lastSyncAt > acc) ? s.lastSyncAt : acc), null);
  const display: SyncDisplayState = deriveSettingsRowState(
    {
      hasBackends: (status?.backends?.length ?? 0) > 0,
      syncInProgress: status?.syncInProgress ?? false,
      lastSyncEpoch: status?.lastSyncEpoch ?? null,
      warnings: status?.warnings ?? [],
    },
    rowBox ? { enabled: true, box: rowBox, lastSyncAt: rowLastSyncAt } : null,
  );

  // Gate dot color on `loading` to keep it in sync with the "Loading..." label.
  // Without this gate, once `status` arrived the dot could flip to a real
  // color during the brief render window before `setLoading(false)` fires,
  // while `primaryLabelForState` was still returning "Loading...".
  const dotColor = loading ? 'bg-fg-muted/40' : dotColorForState(display);
  const primaryLabel = primaryLabelForState(display, loading);
  const badge = badgeForState(display);

  const counts = (syncCount + storageCount) > 0 && display.kind !== 'failing'
    ? [syncCount > 0 ? `${syncCount} synced` : '', storageCount > 0 ? `${storageCount} paused` : ''].filter(Boolean).join(' \u00B7 ')
    : '';

  return (
    <>
      <SettingRow
        // WHY: the icon slot holds the same 16px outline icon as every other
        // settings row (cloud + upload arrow); the status dot moved down next to
        // the "Last synced\u2026" line it describes (Destin, 2026-09-16).
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.24" />
            <path d="M12 13v8" />
            <path d="M8 17l4-4 4 4" />
          </svg>
        }
        title="Backup & sync"
        description={
          <RowStatus dotClassName={dotColor}>
            {counts ? `${primaryLabel} \u00B7 ${counts}` : primaryLabel}
          </RowStatus>
        }
        accessory={badge}
        onClick={() => setOpen(true)}
      />

      {open && createPortal(
        <SyncPopup
          popupRef={popupRef}
          initialStatus={status}
          onClose={() => setOpen(false)}
          onRefresh={loadStatus}
        />,
        document.body
      )}
    </>
  );
}

// --- Popup modal ---

interface SyncPopupProps {
  popupRef: React.RefObject<HTMLDivElement | null>;
  initialStatus: SyncStatus | null;
  onClose: () => void;
  onRefresh: () => void;
}

function SyncPopup({ popupRef, initialStatus, onClose, onRefresh }: SyncPopupProps) {
  // Always mounted when open (parent uses {open && <SyncPopup>}) — so open=true is correct here.
  useEscClose(true, onClose);
  const [status, setStatus] = useState<SyncStatus | null>(initialStatus);
  const [loading, setLoading] = useState(!initialStatus);
  const [showInfo, setShowInfo] = useState(false);
  const { actionFailure, setActionFailure, clearFailure, failAction, failureRef } = useSyncActionFailure();
  const main = useMainBackup(failAction, clearFailure);
  const log = useSyncLog();
  const openWarningDetails = useState<Record<string, boolean>>({});
  // View stack: 'main' | 'add-type' | 'add-config' | 'edit'
  const [view, setView] = useState<'main' | 'add-type' | 'add-config' | 'edit'>('main');
  const [addType, setAddType] = useState<'drive' | 'github' | 'icloud' | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);

  // Derived once, so the Dialog header and the body below cannot disagree about
  // which view is showing.
  const isWizard = view === 'add-type' || view === 'add-config';
  // The wizard step's title and back, shown in THIS popup's shared header (small-fixes-3).
  const [wizardHeader, setWizardHeader] = useState<WizardHeaderInfo | null>(null);
  const closeWizard = () => { setView('main'); setAddType(null); setWizardPreselect(undefined); };
  const isEdit = view === 'edit' && !!editingId;
  // Looked up ONCE and shared by the header and the form, so the title cannot
  // name a different backend from the one being edited.
  const editingBackend = editingId ? (status?.backends?.find((b) => b.id === editingId) ?? null) : null;
  const claude = (window as any).claude;

  useEffect(() => {
    (async () => {
      try {
        const [s, lines] = await Promise.all([
          claude.sync.getStatus(),
          claude.sync.getLog(30),
        ]);
        setStatus(s);
        log.setLogLines(lines);
      } catch {}
      setLoading(false);
    })();
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const s = await claude.sync.getStatus();
      setStatus(s);
      onRefresh();
    } catch {}
  }, [claude, onRefresh]);

  // While the popup is open, patch live-updating fields from the 10s status:data
  // push AND refetch full status when the global marker advances so per-backend
  // lastPushEpoch values stay in sync with the compact header.
  // Ref-tracked epoch avoids scheduling refreshStatus from inside a setState
  // updater (which is a React anti-pattern and was unreliable).
  const lastSeenEpochRef = useRef<number | null>(initialStatus?.lastSyncEpoch ?? null);
  useEffect(() => {
    const handler = (window as any).claude?.on?.statusData?.((data: any) => {
      if (!data) return;
      const epoch = typeof data.lastSyncEpoch === 'number' ? data.lastSyncEpoch : null;
      const advanced = epoch !== null && epoch !== lastSeenEpochRef.current;
      if (advanced) {
        lastSeenEpochRef.current = epoch;
        // Fire-and-forget — refetches full status including per-backend markers
        refreshStatus();
      } else {
        // Same cycle: just patch the cheap fields so timeAgo() re-renders tick forward
        setStatus(prev =>
          prev
            ? {
                ...prev,
                lastSyncEpoch: epoch ?? prev.lastSyncEpoch,
                syncInProgress: data.syncInProgress ?? prev.syncInProgress,
                // The same push says which backups are copying, so a row's "Uploading..." follows the backend between refreshes.
                backends: Array.isArray(data.copyingBackendIds)
                  ? (prev.backends ?? []).map(b => (!!b.syncing === data.copyingBackendIds.includes(b.id) ? b : { ...b, syncing: data.copyingBackendIds.includes(b.id) }))
                  : prev.backends,
                backupMeta: data.backupMeta ?? prev.backupMeta,
                // Per-device recency rides the same push (feeds the device list).
                lastSyncByDevice: data.lastSyncByDevice ?? prev.lastSyncByDevice,
              }
            : prev,
        );
      }
    });
    return () => {
      if (handler) (window as any).claude?.off?.('status:data', handler);
    };
  }, [refreshStatus]);

  // WHY a short poll while a copy runs (backup fixes 2026-11-18, B-1): the row's "Uploading..." comes from the backend,
  // and the ~10 s status push is too slow to show the moment a long first upload finishes (or its failure). Only while
  // some backup is copying; it stops by itself.
  const anyCopying = !!status?.backends?.some(b => b.syncing);
  useEffect(() => {
    if (!anyCopying) return;
    // A hidden window does no work; the next visible tick (or the 10 s push) catches up.
    const timer = setInterval(() => { if (!document.hidden) void refreshStatus(); }, 3000);
    return () => clearInterval(timer);
  }, [anyCopying, refreshStatus]);

  const actions = useBackupActions({
    status, refreshStatus, failAction, clearFailure,
    reloadLog: async () => { log.setLogLines(await claude.sync.getLog(30)); },
  });
  const { handlePushBackend } = actions;

  const handleDismiss = useCallback(async (code: string) => {
    try {
      await claude.sync.dismissWarning(code);
      clearFailure();
      // Fix: filter by w.code now that warnings are SyncWarning objects, not strings.
      setStatus(prev => prev ? { ...prev, warnings: prev.warnings.filter(w => w.code !== code) } : prev);
    } catch (e) { failAction("Couldn't dismiss that warning", e, () => { void handleDismiss(code); }); }
  }, [claude, failAction, clearFailure]);

  // Wizard preselect: when a warning fix-action opens the wizard for a specific backend,
  // we stash the backend id+type here so SyncSetupWizard jumps straight to the right flow.
  const [wizardPreselect, setWizardPreselect] = useState<{ id: string; type: 'drive' | 'github' | 'icloud' } | undefined>();

  // The backup a warning's "Sign in again" is repairing, while the wizard is open for it.
  const reconnectBackend = wizardPreselect ? status?.backends.find(b => b.id === wizardPreselect.id) : undefined;

  const handleFixAction = useCallback(async (w: SyncWarning) => {
    const action = w.fixAction;
    if (!action) return;
    switch (action.kind) {
      case 'open-sync-setup': {
        const backendId = action.payload?.backendId;
        if (backendId) {
          const backend = status?.backends.find(b => b.id === backendId);
          if (backend) {
            setWizardPreselect({ id: backend.id, type: backend.type });
          }
        }
        setView('add-config');
        break;
      }
      case 'open-external':
        await (window as any).claude.shell.openExternal(action.payload.url);
        break;
      case 'retry':
        // WHY the shared handler (error inventory 2026-09-10, false message 1): this
        // case ran its own copy of the upload and set 'uploaded' without reading the
        // answer — pushBackend never throws, it RETURNS { success: false } — so a failed
        // upload read "Uploaded!". handlePushBackend reads it. One path, so the warning's
        // Retry and the menu's "Upload now" cannot drift apart again.
        await handlePushBackend(action.payload.backendId);
        break;
      case 'dismiss':
        await handleDismiss(w.code);
        break;
      case 'recheck-settings':
        // Asking for the status reads the settings file again, which retries a repair that could not be saved.
        try { await refreshStatus(); clearFailure(); }
        catch (e) { failAction("Couldn't check the backup settings", e, () => { void handleFixAction(w); }); }
        break;
      case 'start-fresh':
        // Sets the unreadable settings file aside (kept, dated) so backups can be set up again; the notice goes with it.
        try {
          await claude.sync.startFresh();
          clearFailure();
          await refreshStatus();
        } catch (e) { failAction("Couldn't set the damaged file aside", e, () => { void handleFixAction(w); }); }
        break;
    }
  }, [status, claude, handleDismiss, handlePushBackend, refreshStatus, failAction, clearFailure]);

  if (loading) {
    // Overlay layer L2 — theme-driven via Scrim/OverlayPanel (matches SettingsPanel popups).
    return (
      <>
        <Dialog
          open
          onClose={onClose}
          aria-label="Backup & sync"
          size="panel"
          fill
          scrollBody={false}
          noScreen="a transient loading spinner before settings/sync replaces it; never worth a picture"
        >
          <LoadingState what="sync status" className="h-full" />
        </Dialog>
      </>
    );
  }

  return (
    // Overlay layer L2 — theme-driven via Scrim/OverlayPanel (matches SettingsPanel popups).
    <>
      {/* fill, not a fixed 640px: this panel swaps between its main view, the
          setup wizard and the explainer, and would otherwise resize under the
          cursor on every step. */}
      {/* D1: ONE header for every view this panel switches between. Title, back
          affordance and scroll body are all derived from the same state that
          picks the body below, so they cannot disagree about which view you are
          on — which is what four separately-maintained headers could. */}
      {/* The loading view above carries no screen mark on purpose: `shoot`
          waits for this one, so a picture never shows the spinner. */}
      <Dialog
        screen="settings/sync"
        open
        onClose={onClose}
        panelRef={popupRef}
        title={
          showInfo ? 'About Backup & sync'
            : isWizard ? (wizardHeader?.title ?? 'Add a backup')
              : isEdit ? `Edit ${editingBackend?.label ?? 'backup'}`
                : 'Backup & sync'
        }
        onBack={
          showInfo ? () => setShowInfo(false)
            : isEdit ? () => { setView('main'); setEditingId(null); }
              // A wizard step's own back; the first step goes back to Backup & sync.
              : isWizard ? (wizardHeader?.onBack ?? closeWizard)
              : undefined
        }
        headerActions={!showInfo && !isWizard && !isEdit ? <InfoIconButton onClick={() => setShowInfo(true)} /> : undefined}
        aria-label="Backup & sync"
        size="panel"
        fill
        // The wizard still owns its body — each step has its own scroll area — but since
        // small-fixes-3 its title and back are this popup's shared header.
        scrollBody={!isWizard}
      >
        {showInfo ? (
          <SettingsExplainer
            intro={SYNC_EXPLAINER.intro}
            sections={SYNC_EXPLAINER.sections}
          />
        ) : (view === 'add-type' || view === 'add-config') ? (
          // Guided setup wizard handles type selection, prereq check, OAuth, and config
          <WizardHeaderContext.Provider value={setWizardHeader}>
          <SyncSetupWizard
            initialType={addType ?? undefined}
            existingBackends={(status?.backends ?? []).map(b => ({ type: b.type, config: b.config }))}
            onComplete={async (instance) => {
              // WHY no catch (error inventory 2026-09-10, false message 2): a `catch {}`
              // here swallowed a failed save, and the wizard shows its error box ONLY when
              // this rejects — so it announced "You're all set!" for a backup never written.
              const added = await claude.sync.addBackend(instance);
              await refreshStatus();
              // WHY the first upload runs in the background (backup fixes 2026-11-18, B-1; Destin: close, show progress
              // on the row): with conversations and project files now copied as well, a first upload can take many
              // minutes, and the wizard sat open the whole time. It closes the moment the backup is SAVED. The row says
              // "Uploading…" from the backend's own state, and a failure lands in the same red box under the row as a
              // failed "Upload now" — exactly what Sign in again (onReconnect below) already does.
              // Auto-backup off: nothing is attempted and nothing is claimed.
              if (instance.syncEnabled && typeof added?.id === 'string') void handlePushBackend(added.id);
            }}
            onClose={closeWizard}
            preselectedBackendId={wizardPreselect?.id}
            preselectedBackendType={wizardPreselect?.type}
            reconnectRemote={reconnectBackend?.type === 'drive' ? (reconnectBackend.config?.rcloneRemote || 'gdrive') : undefined}
            onReconnect={reconnectBackend?.type === 'drive' ? async (remoteName) => {
              await reconnectDriveBackend(claude, reconnectBackend, remoteName);
              // A good upload proves it works and clears the failure; the row shows "Uploading…" and any failure
              // lands in its usual error box, so the wizard does not sit open for a long first upload.
              void refreshStatus().then(() => handlePushBackend(reconnectBackend.id));
            } : undefined}
          />
          </WizardHeaderContext.Provider>
        ) : view === 'edit' && editingId ? (
          <EditBackendForm
            backend={editingBackend}
            onSave={async (updates) => {
              const save = async () => {
                try {
                  await claude.sync.updateBackend(editingId, updates);
                  clearFailure();
                  await refreshStatus();
                } catch (e) { failAction("Couldn't save your changes to this backup", e, () => { void save(); }); }
              };
              await save();
              setView('main');
              setEditingId(null);
            }}
          />
        ) : (
        // D1: header, close and scroll body all come from the shell now.
        // WHY space-y-4 (fix batch 1, 2026-09-24): design guide Settings
        // spacing, 16px between groups — was space-y-6 (24px).
        <div className="space-y-4">
            {actionFailure && (
              <div ref={failureRef} className="scroll-mt-2">
                <ErrorState variant="inline" message={actionFailure.message} details={actionFailure.details || undefined}
                  onRetry={() => { const retry = actionFailure.retry; setActionFailure(null); retry(); }} />
              </div>
            )}

            <SyncMainBackup main={main} status={status} />

            <SyncAdditionalBackups
              actions={actions}
              status={status}
              onAdd={(type) => { if (type) { setAddType(type); setView('add-config'); } else setView('add-type'); }}
              onEdit={(id) => { setEditingId(id); setView('edit'); }}
            />

            {status?.warnings && status.warnings.length > 0 && (
              <SyncWarningsSection
                warnings={status.warnings}
                openDetails={openWarningDetails[0]}
                setOpenDetails={openWarningDetails[1]}
                onDismiss={(code) => { void handleDismiss(code); }}
                onFix={(w) => { void handleFixAction(w); }}
              />
            )}

            {/* Removed projects and their GitHub backups (backlog row 10) — RemovedProjectsCard. */}
            <RemovedProjectsCard removed={main.spacesStatus?.removed} />

            <SyncLogSection log={log} />

            {/* Empty state before the first sync status arrives. Copy fix: this
                used to say "Install the YouCoded toolkit" — the toolkit is
                deprecated and the app owns sync natively now. */}
            {!status && !loading && (
              <div className="text-center py-6">
                <div className="text-fg-muted text-sm mb-1">No sync data</div>
                <div className="text-fg-muted text-2xs">Sync hasn't run yet. Configure a backup destination to get started.</div>
              </div>
            )}
        </div>
        )}
      </Dialog>

      {/* Connect-GitHub device-flow modal. Own L2 overlay so it sits above the
          sync popup. onConnected refreshes github status + re-kicks a failed
          enable; every close path aborts main's poll inside the modal. */}
      {main.showConnectGithub && (
        <ConnectGithubModal
          onClose={() => main.setShowConnectGithub(false)}
          onConnected={() => { void main.handleGithubConnected(); }}
        />
      )}

      <SyncBackupDialogs actions={actions} status={status} />

    </>
  );
}
