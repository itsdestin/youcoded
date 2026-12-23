// Update popup, opened from the StatusBar version pill: "Update available" with the newer
// entries, else "What's new" with the full changelog. Cache lives in changelog-service.ts.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { UpdateInstallProgressEvent, UpdateLaunchResult } from '../../shared/update-install-types';
import { createPortal } from 'react-dom';
import MarkdownContent from './MarkdownContent';
import { Button, Callout, CARD_LEVEL_1, Dialog, ErrorState, FieldError, LoadingState, ProgressBar, SectionLabel } from './ui';
import BrailleSpinner from './BrailleSpinner';
import { BugReportPopup } from './development/BugReportPopup';
import { BetaChannelRow, useAutoInstall } from './BetaChannelToggle';
import { plainMessage, stripInvokeWrapper } from '../utils/ipc-error';
import { startedHere } from '../state/screen-place'; // a chat started here counts as going to it
import { featureWorks } from '../feature-gate';
import { copyText } from './context-menu/clipboard';
import { announceFailed } from '../utils/announce';
import { useOfficeAlerts } from './office/office-store';

// Error codes where a fresh download may succeed; for the rest the browser link is the way out.
// verify-failed: main deleted the bad file. install-cancelled: retry raises the password prompt.
const RETRIABLE_ERROR_CODES = new Set(['network-failed', 'disk-full', 'file-missing', 'verify-failed', 'install-cancelled', 'unconfirmed']);
function isRetriableErrorCode(code: string): boolean {
  return RETRIABLE_ERROR_CODES.has(code);
}

/**
 * The installer's code from a rejected download (`<code>: <detail>`, update-installer.ts).
 * Strip only Electron's "Error invoking remote method" wrapper first; plainMessage would
 * rewrite the code away. No code-shaped prefix (e.g. a remote timeout): network-failed.
 */
function downloadErrorCode(e: unknown): string {
  const raw = (e as { message?: unknown } | null | undefined)?.message;
  const match = /^([a-z][a-z-]*)(?::|$)/.exec(stripInvokeWrapper(typeof raw === 'string' ? raw : ''));
  return match ? match[1] : 'network-failed';
}

// Codes with their own message; the rest say 'Launch failed'.
function updateErrorMessage(code: string): string {
  if (code === 'signature-invalid') return "This update couldn't be verified, so it wasn't installed. Your current version still works.";
  // A sentence for the notice box; the button beside it says only "Try again".
  if (code === 'verify-failed') return "The download was damaged, so it wasn't installed.";
  // Not "damaged": a real signed release, just older than one already run here.
  if (code === 'older-than-installed') return "This update is older than a version you've already run on this computer, so it wasn't installed.";
  if (code === 'disk-full') return "There isn't enough free space on this computer for the update.";
  // Usually offline, but the release's signed file can also answer with an error: say the cause only as an "if".
  if (code === 'unconfirmed') return "Couldn't check the update, so it wasn't installed. If you're offline, reconnect and try again.";
  // Linux packages need an administrator password.
  if (code === 'install-cancelled') return 'The password prompt was closed, so nothing was installed.';
  if (code === 'install-failed') return "Your package manager wouldn't install the update.";
  if (code === 'appimage-not-writable') return "YouCoded is in a folder it can't change, so the update couldn't be installed.";
  // Only that it did not open is known, not that the file is corrupt.
  if (code === 'dmg-corrupt') return "macOS couldn't open the installer.";
  if (code === 'file-missing') return 'The downloaded update is no longer on this computer.';
  if (code === 'unsupported-platform') return "This copy of YouCoded can't install updates itself.";
  return 'Launch failed';
}

/** The failure notice's sentence: the code's own words, else which step stopped. Never guess. */
function updateFailureSentence(code: string, stage: 'download' | 'launch' | 'restart'): string {
  const own = updateErrorMessage(code);
  if (own !== 'Launch failed') return own;
  if (stage === 'launch' && code === 'busy') return 'Another update installation is already running.';
  return stage === 'launch' ? "The installer didn't start." : "The update didn't download.";
}

interface UpdateStatus {
  current: string;
  latest: string;
  update_available: boolean;
  download_url: string | null;
  /** Already downloaded in the background: button becomes Restart to update. */
  downloaded?: boolean;
  /** Installing asks for a password, so quitting does not install; only Restart does. */
  needs_password?: boolean;
  /** Installed from an unofficial package (AUR): the app neither downloads nor installs. */
  managed_by_other_package?: boolean;
  /** A quit really would install it (staged, not refused, under the failure limit). */
  installs_on_quit?: boolean;
  failed_before?: boolean;
}

// Mirrors ChangelogIpcResult (preload.ts) and ChangelogResult (changelog-service.ts): edit all.
// The IPC-parity test does not cover shapes, so drift is silent.
interface ChangelogEntry { version: string; date?: string; body: string; }

interface ChangelogData {
  markdown: string | null;
  entries: ChangelogEntry[];
  fromCache: boolean;
  error?: boolean;
}

interface Props {
  open: boolean;
  onClose: () => void;
  updateStatus: UpdateStatus;
}

// Release notes open with a CLI-baseline line meant for the release team; hide it.
const BASELINE_LINE = /^\s*\*\*Claude Code CLI baseline:\*\*.*(?:\r?\n)?/gm;
function withoutBaseline(body: string): string {
  return body.replace(BASELINE_LINE, '').trim();
}

export default function UpdatePanel({ open, onClose, updateStatus }: Props) {
  const [data, setData] = useState<ChangelogData | null>(null);
  const [loading, setLoading] = useState(false);
  // The subtitle follows the auto-install switch.
  const [autoInstall] = useAutoInstall();

  // A browser or paired phone is refused the notes, the download and the restart.
  const here = featureWorks('app-update') || featureWorks('whats-new');
  const [attempt, setAttempt] = useState(0);

  // Escape to close.
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  // Force a refresh only when an update is waiting; else the cache self-invalidates by version.
  useEffect(() => {
    if (!open || !here) return;
    setLoading(true);
    window.claude.update
      .changelog({ forceRefresh: updateStatus.update_available })
      .then((res: ChangelogData) => setData(res))
      .catch(() => setData({ markdown: null, entries: [], fromCache: false, error: true }))
      .finally(() => setLoading(false));
  }, [open, here, updateStatus.update_available, attempt]);

  // ── Install state machine ────────────────────────────────────────────────
  type InstallState =
    | { kind: 'idle' }
    // Waiting on the close-window prompt or the restart.
    | { kind: 'restarting' }
    | { kind: 'downloading'; jobId: string | null; percent: number }
    | { kind: 'ready'; jobId: string; filePath: string }
    | { kind: 'launching'; jobId: string; phase: 'preparing' | 'handoff' | Exclude<UpdateInstallProgressEvent['phase'], 'failed'>; output: string }
    // `stage`: which step failed, so a failed download never reads "Launch failed".
    // manual: no password prompt available; `command` finishes the install.
    | { kind: 'manual'; command: string; filePath: string }
    | { kind: 'error'; code: string; stage: 'download' | 'launch' | 'restart'; command?: string; output?: string };

  const [installState, setInstallState] = useState<InstallState>({ kind: 'idle' });
  // Unsaved files hold the restart after main has already answered "restarting": give the button back, or it
  // spins behind the unsaved list and stays spinning after Keep editing.
  const { quitRefused } = useOfficeAlerts();
  useEffect(() => {
    if (quitRefused) setInstallState((prev) => (prev.kind === 'restarting' ? { kind: 'idle' } : prev));
  }, [quitRefused]);
  const [reportMode, setReportMode] = useState<'report' | 'diagnose' | null>(null);
  const launchJobRef = useRef<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const lastInstallProgress = useRef<UpdateInstallProgressEvent | null>(null);
  const unknownOutcome = installState.kind === 'error'
    && (installState.code === 'install-timeout' || installState.code === 'launch-unknown');
  // Keep watching a launched job while closed: closing cannot cancel the package manager.
  const watchInstall = open || launchJobRef.current !== null;
  useEffect(() => {
    if (!watchInstall) return;
    return window.claude.update.onInstallProgress((event) => {
      if (event.jobId !== launchJobRef.current) return;
      lastInstallProgress.current = event;
      if (!openRef.current) return;
      if (event.phase === 'failed') {
        launchJobRef.current = null;
        setInstallState({ kind: 'error', stage: 'launch', code: event.error, command: event.command, output: event.output });
        return;
      }
      setInstallState(prev => prev.kind === 'launching'
        || (prev.kind === 'error' && event.phase === 'restarting'
          && (prev.code === 'install-timeout' || prev.code === 'launch-unknown'))
        ? { kind: 'launching', ...event }
        : prev);
    });
  }, [watchInstall]);
  useEffect(() => {
    if (!open || !lastInstallProgress.current) return;
    const event = lastInstallProgress.current;
    if (event.phase === 'failed') {
      launchJobRef.current = null;
      setInstallState({ kind: 'error', stage: 'launch', code: event.error, command: event.command, output: event.output });
      return;
    }
    setInstallState(prev => prev.kind === 'launching'
      || (prev.kind === 'error' && event.phase === 'restarting'
        && (prev.code === 'install-timeout' || prev.code === 'launch-unknown'))
      ? { kind: 'launching', ...event }
      : prev);
  }, [open]);
  // Command that finishes a Linux update by hand (no password dialog, or refused).
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [runningCommand, setRunningCommand] = useState(false);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const finishCommand = installState.kind === 'manual' ? installState.command
    : installState.kind === 'error' && !unknownOutcome ? installState.command
    : undefined;

  const copyFinishCommand = useCallback(async (command: string) => {
    if (!(await copyText(command))) { announceFailed('copy'); return; }
    setCopiedCommand(true);
    setTimeout(() => setCopiedCommand(false), 1500);
  }, []);

  const runFinishCommand = useCallback(async (command: string) => {
    // Busy guard: a double-click would open two terminals.
    setRunningCommand(true);
    setTerminalError(null);
    try { await startedHere(window.claude.engine.runInTerminal(command)); }
    catch (e: unknown) { setTerminalError(plainMessage(e)); }
    finally { setRunningCommand(false); }
  }, []);
  // A ref: the progress handler needs the freshest jobId without resubscribing.
  const activeJobIdRef = useRef<string | null>(null);
  // Our own download() is unanswered; don't treat its job as stale.
  const downloadRequestPending = useRef(false);

  // Only one download runs at a time, so any progress while `downloading` is ours; jobId comes
  // from the first event. Keep percent -1 (unknown length). Also watched while closed, for
  // failures only, else a job dying then leaves "Downloading…" forever.
  const watchProgress = open || installState.kind === 'downloading';
  useEffect(() => {
    if (!watchProgress) return;
    const unsub = window.claude.update.onProgress((ev) => {
      if (ev.failed) {
        setInstallState(prev => prev.kind === 'downloading'
          ? { kind: 'error', code: ev.error ?? 'network-failed', stage: 'download' } : prev);
        return;
      }
      if (!openRef.current) return;
      setInstallState(prev => {
        if (prev.kind !== 'downloading') return prev;
        if (!activeJobIdRef.current) activeJobIdRef.current = ev.jobId;
        return { kind: 'downloading', jobId: ev.jobId, percent: ev.percent };
      });
    });
    return unsub;
  }, [watchProgress]);

  // On open, show a cached finished download or a running job. Only from `idle`, so a
  // user-started download is not overwritten.
  useEffect(() => {
    if (!open || !here) return;
    if (!updateStatus.update_available) return;
    let cancelled = false;
    (async () => {
      const cached = await window.claude.update.getCachedDownload(updateStatus.latest);
      if (cancelled) return;
      if (!cached) {
        // Nothing running or on disk: a leftover "Downloading…" is stale.
        setInstallState(prev => prev.kind === 'downloading' && !downloadRequestPending.current ? { kind: 'idle' } : prev);
        return;
      }
      if ('downloading' in cached) {
        // A reopened popup finds the job still running.
        activeJobIdRef.current = cached.downloading.jobId;
        setInstallState(prev => prev.kind === 'idle'
          ? { kind: 'downloading', jobId: cached.downloading.jobId, percent: cached.downloading.percent }
          : prev);
        return;
      }
      setInstallState(prev => prev.kind === 'idle'
        ? { kind: 'ready', jobId: 'cached', filePath: cached.filePath }
        : prev);
    })();
    return () => { cancelled = true; };
  }, [open, here, updateStatus.update_available, updateStatus.latest]);

  // A download nobody here was waiting on arrives as `downloaded` in the status.
  useEffect(() => {
    if (updateStatus.downloaded) setInstallState(prev => prev.kind === 'downloading' ? { kind: 'idle' } : prev);
  }, [updateStatus.downloaded]);

  // Closing never cancels a download or forgets a launch outcome: an error can arrive while
  // closed, and reopening must not offer a second install over an uncertain first one.
  useEffect(() => {
    if (open) return;
    setInstallState(prev => prev.kind === 'launching' || prev.kind === 'manual' || prev.kind === 'downloading'
      || (prev.kind === 'error' && prev.stage === 'launch') ? prev : { kind: 'idle' });
  }, [open]);

  const runLaunch = useCallback(async (jobId: string, filePath: string) => {
    if (launchJobRef.current) return;
    launchJobRef.current = jobId;
    lastInstallProgress.current = null;
    setInstallState({ kind: 'launching', jobId, phase: 'preparing', output: '' });
    let result: UpdateLaunchResult;
    try {
      result = await window.claude.update.launch(jobId, filePath);
    } catch (error) {
      // A broken transport does not mean the package manager stopped.
      setInstallState({ kind: 'error', code: 'launch-unknown', stage: 'launch', output: plainMessage(error) });
      return;
    }
    if (!result.success) {
      // Linux returns the command to finish by hand.
      if (result.error !== 'install-timeout') launchJobRef.current = null;
      setInstallState({ kind: 'error', code: result.error, stage: 'launch', command: result.command, output: result.output });
      return;
    }
    if ('fallback' in result && result.fallback === 'manual') {
      launchJobRef.current = null;
      setInstallState({ kind: 'manual', command: result.command, filePath: result.filePath });
      return;
    }
    if ('fallback' in result && result.fallback === 'browser') {
      // Missing APPIMAGE opened the browser; nothing left to track.
      launchJobRef.current = null;
      lastInstallProgress.current = null;
      setInstallState({ kind: 'idle' });
      onClose();
      return;
    }
    // Only Linux's confirmed restart reports success; Windows/macOS just hand off.
    const progress = lastInstallProgress.current as UpdateInstallProgressEvent | null;
    setInstallState({ kind: 'launching', jobId,
      phase: progress?.phase === 'restarting' ? 'restarting' : 'handoff', output: progress?.output ?? '' });
  }, [onClose]);

  // With chats open, main asks via the close-window prompt; declining gives restarting:false.
  const handleRestart = useCallback(async () => {
    setInstallState({ kind: 'restarting' });
    try {
      const api = window.claude.update as unknown as { restartToUpdate: () => Promise<{ restarting: boolean; fallback?: { kind: 'browser' } | { kind: 'manual'; command: string; filePath: string } }> };
      const result = await api.restartToUpdate();
      // The installer couldn't run: main returns a manual command or the browser.
      if (result.fallback?.kind === 'manual') { setInstallState({ kind: 'manual', command: result.fallback.command, filePath: result.fallback.filePath }); return; }
      if (result.fallback?.kind === 'browser') { setInstallState({ kind: 'idle' }); onClose(); return; }
      if (!result.restarting) setInstallState({ kind: 'idle' });
    } catch (e: unknown) {
      // Restart can fail before any installer exists, so no "installer didn't start".
      const code = downloadErrorCode(e);
      const known = updateErrorMessage(code) !== 'Launch failed' || code === 'busy';
      setInstallState(known
        // 'unconfirmed' keeps the step, so Try again restarts.
        ? { kind: 'error', code, stage: code === 'unconfirmed' ? 'restart' : 'launch' }
        : { kind: 'error', code: 'restart-failed', stage: 'restart', output: plainMessage(e) });
    }
  }, [onClose]);

  const handleUpdate = useCallback(async () => {
    // Already downloaded: launch.
    if (installState.kind === 'ready') {
      await runLaunch(installState.jobId, installState.filePath);
      return;
    }
    // Else download, keeping the -1 percent sentinel.
    try {
      setInstallState({ kind: 'downloading', jobId: null, percent: -1 });
      downloadRequestPending.current = true;
      const result = await window.claude.update.download().finally(() => { downloadRequestPending.current = false; });
      // Closing keeps the download running, so end in Ready even when closed.
      activeJobIdRef.current = result.jobId;
      setInstallState({ kind: 'ready', jobId: result.jobId, filePath: result.filePath });
      // One press: with the popup open, go on to Restart. Never restart if it was closed, or
      // on a password computer (they press Restart themselves).
      if (openRef.current && !updateStatus.needs_password) await handleRestart();
    } catch (e: unknown) {
      setInstallState({ kind: 'error', code: downloadErrorCode(e), stage: 'download' });
    }
  }, [installState, runLaunch, handleRestart, updateStatus.needs_password]);

  const readyToRestart = !!updateStatus.downloaded && (installState.kind === 'idle' || installState.kind === 'ready');

  const handleFallbackBrowser = useCallback(async () => {
    if (updateStatus.download_url) {
      await window.claude.shell.openExternal(updateStatus.download_url);
    }
    onClose();
  }, [onClose, updateStatus.download_url]);
  // ────────────────────────────────────────────────────────────────────────

  if (!open) return null;

  const handleOpenOnGithub = async () => {
    await window.claude.shell.openChangelog();
  };

  // Body: update waiting → newer entries (newest one if the changelog lags); else everything.
  let body: React.ReactNode;
  // Offline, a waiting update gets the saved notes back: if they stop at the installed version they
  // are not the update's notes.
  const stale = updateStatus.update_available && data?.fromCache
    && data.entries.findIndex(e => e.version === updateStatus.current) <= 0;
  if (!here) {
    body = (
      <div className={`${CARD_LEVEL_1} p-3 space-y-2 text-sm text-fg`}>
        {updateStatus.update_available ? <p>Update YouCoded on the computer itself.</p> : (
          <>
            <p>Release notes are on GitHub.</p>
            <Button size="sm" variant="secondary" onClick={handleOpenOnGithub}>Open on GitHub</Button>
          </>
        )}
      </div>
    );
  } else if (loading) {
    body = <LoadingState what="changelog" />;
  } else if (data?.error || stale || (data !== null && !data.markdown && !data.entries?.length)) {
    body = (
      <ErrorState mode="recoverable" message="Couldn't load the release notes."
        onRetry={() => setAttempt(n => n + 1)}
        moreActions={[{ label: 'Open on GitHub', onClick: handleOpenOnGithub }]} />
    );
  } else if (!data) {
    body = <LoadingState what="changelog" />;
  } else if (updateStatus.update_available || data.entries.length > 0) {
    // Parsed entries (the raw file is only a fallback: no version headings). Filter by POSITION,
    // not semver: the file is newest-first and version numbers have been reset before.
    const currentIdx = data.entries.findIndex(e => e.version === updateStatus.current);
    let shown: ChangelogEntry[];
    if (!updateStatus.update_available) {
      // No update: every version.
      shown = data.entries;
    } else if (currentIdx === -1) {
      // Current version not in the changelog: newest only.
      shown = data.entries.length > 0 ? [data.entries[0]] : [];
    } else if (currentIdx === 0) {
      // Already at the top (changelog lags the release): don't show an empty popup.
      shown = [data.entries[0]];
    } else {
      // Only newer versions.
      shown = data.entries.slice(0, currentIdx);
    }
    // One labelled first-level card per version.
    body = (
      <>
        {shown.map(e => (
          <section key={e.version}>
            <SectionLabel className="mb-2">v{e.version}{e.date ? ` · ${e.date}` : ''}</SectionLabel>
            {/* text-fg: notes set no colour, near-invisible on dark themes otherwise. */}
            <div className={`${CARD_LEVEL_1} p-3 text-fg text-sm`}><MarkdownContent content={withoutBaseline(e.body)} /></div>
          </section>
        ))}
      </>
    );
  } else if (data.markdown) {
    // Full changelog: one card.
    body = (
      <section>
        <SectionLabel className="mb-2">Release notes</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 text-fg text-sm`}><MarkdownContent content={data.markdown} /></div>
      </section>
    );
  }

  return createPortal(
    <>
      <Dialog
        screen="chat/update"
        open
        onClose={onClose}
        size="document"
        title={updateStatus.update_available ? (updateStatus.downloaded ? 'Update ready' : 'Update available') : "What's new"}
        // When it installs.
        subtitle={updateStatus.update_available && updateStatus.downloaded
          ? (updateStatus.needs_password
            ? 'Downloaded. Restarting asks for your password, then installs it.'
            // "Installs by itself" only if the switch is on and a quit really would install.
            : autoInstall === true && updateStatus.installs_on_quit === true
              ? 'Downloaded. Installs by itself the next time you quit YouCoded.'
              : 'Downloaded. Restart when you are ready.')
          : undefined}
        // Footer slot keeps Update in view while notes fade under it.
        footer={!here ? undefined : updateStatus.update_available && updateStatus.managed_by_other_package ? (
          // Packaged elsewhere: the official download would conflict, so no button. Not an error.
          <div className={`${CARD_LEVEL_1} p-3 text-sm text-fg`} role="status">
            This copy of YouCoded was installed from another package, so it can't update itself. Update it with your package manager.
          </div>
        ) : updateStatus.update_available ? (
          // A lone button is full width.
          <div className="flex flex-col">
            {/* No bar for percent -1 (no Content-Length). */}
            {installState.kind === 'downloading' && installState.percent >= 0 && (
              <ProgressBar
                percent={installState.percent}
                showLabel
                aria-label="Download progress"
                className="w-full mb-2"
              />
            )}
            {/* Otherwise the app just reopens old, with the same offer and no word why. */}
            {updateStatus.failed_before && (installState.kind === 'idle' || installState.kind === 'ready') && (
              <Callout compact tone="warning" className="mb-2"
                actions={<Button size="sm" variant="secondary" onClick={handleFallbackBrowser}>Open in browser instead</Button>}>
                The last install of this update didn't finish.
              </Callout>
            )}
            {/* A failed update: notice box in the button's place. No browser fallback for a
                damaged download (see below). */}
            {installState.kind === 'launching' || installState.kind === 'restarting' ? (
              <div role="status" aria-live="polite">
                {/* Keep the full-width button and relabel it per step; disabled stops a second run. */}
                <Button size="lg" className="w-full" disabled aria-busy="true">
                  <span aria-hidden="true"><BrailleSpinner size="sm" colorCycle={false} className="text-inherit" /></span>
                  {/* Last reported step only, capped for noisy scripts. */}
                  <span className="min-w-0 truncate">
                    {installState.kind === 'restarting' ? 'Restarting YouCoded…'
                      : installState.phase === 'preparing' ? 'Preparing the installer…'
                      : installState.phase === 'authorizing' ? 'Waiting for administrator approval…'
                      : installState.phase === 'restarting' ? 'Restarting YouCoded…'
                      : installState.phase === 'handoff' ? 'Opening the installer…'
                      : installState.output.trim().split(/[\r\n]+/).at(-1)?.trim().slice(0, 160) || 'Running the installer…'}
                  </span>
                </Button>
              </div>
            ) : installState.kind === 'error' && installState.code === 'unconfirmed' ? (
              // No bug report: there is nothing to report about being offline.
              <ErrorState mode="recoverable" message={updateErrorMessage('unconfirmed')}
                onRetry={installState.stage === 'restart' ? handleRestart : handleUpdate}
                moreActions={[{ label: 'Open in browser instead', onClick: handleFallbackBrowser }]} />
            ) : installState.kind === 'error' && installState.stage === 'restart' ? (
              <ErrorState
                title="Couldn't restart to update."
                explainer="Your current version is still running."
                onDiagnose={() => setReportMode('diagnose')}
                onReportBug={() => setReportMode('report')}
                onRetry={handleRestart}
                details={installState.output}
              />
            ) : installState.kind === 'error' && installState.code !== 'signature-invalid' ? (
              <ErrorState
                {...(unknownOutcome ? {
                  title: "Couldn't confirm the installation result.",
                  explainer: 'The installer may still be running. Check your system’s package manager before trying another installation.',
                  onDiagnose: () => setReportMode('diagnose'),
                } : { message: updateFailureSentence(installState.code, installState.stage) })}
                onReportBug={() => setReportMode('report')}
                onRetry={isRetriableErrorCode(installState.code) ? handleUpdate : undefined}
                details={installState.output}
                moreActions={!unknownOutcome && installState.code !== 'verify-failed' && installState.code !== 'older-than-installed'
                  && !(installState.stage === 'launch' && installState.code === 'busy') ? [
                  { label: 'Open in browser instead', onClick: handleFallbackBrowser },
                ] : undefined}
              />
            ) : (
            <Button
              size="lg"
              className="w-full"
              onClick={readyToRestart ? handleRestart : handleUpdate}
              disabled={
                installState.kind === 'downloading' ||
                // The command block below is the next step.
                installState.kind === 'manual' ||
                // Retry would not help.
                (installState.kind === 'error' && !isRetriableErrorCode(installState.code))
              }
            >
              {/* Replaces Update now after the background download. */}
              {readyToRestart && `Restart to update: v${updateStatus.current} → v${updateStatus.latest}`}
              {!readyToRestart && installState.kind === 'idle' && `Update now: v${updateStatus.current} → v${updateStatus.latest}`}
              {installState.kind === 'downloading' && (
                installState.percent >= 0 ? `Downloading ${installState.percent}%…` : 'Downloading…'
              )}
              {!readyToRestart && installState.kind === 'ready' && 'Launch installer'}
              {installState.kind === 'manual' && 'Downloaded — one step left'}
              {/* Only a blocked update reaches here. */}
              {installState.kind === 'error' && 'Update blocked'}
            </Button>
            )}
            {/* No browser fallback after a failed verification: it opens the very file the check
                refused. Retry re-downloads and re-verifies. */}
            {/* Downloaded; installing a system package needs a password: command, Copy, Run. */}
            {finishCommand && (
              <div className="w-full mt-2 text-left">
                <p className="text-xs text-fg-dim mb-1">
                  {installState.kind === 'manual'
                    ? 'The update is downloaded. Finish it with this command — it asks for your password:'
                    : 'You can finish the update yourself with this command:'}
                </p>
                <div className="flex items-start gap-1.5 rounded-md bg-inset px-2 py-1.5">
                  {/* Explicit ink for dark themes. */}
                  <pre className="flex-1 min-w-0 text-3xs text-fg-2 font-mono whitespace-pre-wrap break-words select-all">{finishCommand}</pre>
                  <Button size="sm" variant="ghost" onClick={() => void copyFinishCommand(finishCommand)} className="shrink-0 -my-1">
                    {copiedCommand ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <div className="flex justify-end gap-1.5 mt-1.5">
                  <Button size="sm" variant="secondary" onClick={() => void runFinishCommand(finishCommand)} disabled={runningCommand}>
                    Run in terminal
                  </Button>
                </div>
                {/* Design guide error line. */}
                {terminalError && <FieldError as="p" size="2xs" className="mt-1">{terminalError}</FieldError>}
              </div>
            )}
            {installState.kind === 'error' && installState.code === 'signature-invalid' && (
              <div className="text-xs mt-2">
                {/* FieldError: no coloured body text. */}
                <FieldError as="p" size="2xs">{updateErrorMessage('signature-invalid')}</FieldError>
              </div>
            )}
          </div>
        ) : undefined}
      >
        {/* Beta switch at the end of the scroll, shown in both modes (the footer exists only with
            an update). Renders nothing where unavailable. */}
        {body}
        <BetaChannelRow card />
      </Dialog>
      <BugReportPopup open={reportMode !== null} onClose={() => setReportMode(null)} context={{
        surface: 'App update', diagnose: reportMode === 'diagnose',
        error: installState.kind === 'error' ? installState.output ?? installState.code : undefined,
      }} />
    </>,
    document.body,
  );
}
