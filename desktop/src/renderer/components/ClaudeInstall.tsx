import React from 'react';
import BrailleSpinner from './BrailleSpinner';
import { ProgressBar } from './ui/ProgressBar';
import { StatusStrip } from './ui/StatusStrip';
import { ErrorState } from './ui/states';
import type { ClaudeInstallProgress } from '../../shared/claude-install-types';
import { installDetail, installPercent, useClaudeInstallProgress } from '../state/claude-install-progress';
import { ScreenMark } from '../shoot-mode';
import { useInstallTabFor, type InstallTab } from '../state/install-on-start';

// The three places Claude Code's install shows itself (Install on Start redesign, 2026-12-09, owner-approved sketches
// "ib" Card, "tb" tab with the band above the message box, "tf" tab failed). Wording is the owner's: "First launch only".

/** A real percent when the total is known; otherwise the app's sweeping bar (never a made-up percent). */
function InstallBar({ progress, label }: { progress: ClaudeInstallProgress; label: string }) {
  const pct = installPercent(progress);
  if (pct != null) return <ProgressBar percent={pct} showLabel className="flex-1 min-w-0" aria-label={label} />;
  // WHY the same sweep the model-loading bars use: an unknown total must read as "working", not as "stuck at 0%".
  return (
    <div className="flex items-center gap-2 flex-1 min-w-0">
      <div className="model-load-track flex-1 h-1.5 rounded-full bg-inset" role="progressbar" aria-label={label} />
    </div>
  );
}

/** Welcome screen while installing: stands exactly where the form was, so nothing jumps. The caller supplies the wrapper's width. */
export function InstallingCard({ active }: { active: boolean }) {
  const progress = useClaudeInstallProgress(active);
  const detail = installDetail(progress);
  return (
    <div className="layer-surface w-full p-3 flex flex-col gap-2">
      <div className="flex items-center gap-2 text-sm text-fg">
        <BrailleSpinner size="xs" />
        <span>Installing Claude Code</span>
      </div>
      <InstallBar progress={progress} label="Installing Claude Code" />
      {detail && <p className="text-xs text-fg-2 tabular-nums">{detail}</p>}
      <p className="text-3xs text-fg-muted">First launch only. Your session starts when this finishes.</p>
    </div>
  );
}

/** The band above the message box in the "New session" tab, in the slot NativeStartupNotice uses. */
export function ClaudeInstallNotice({ sessionId }: { sessionId: string | null }) {
  const tab = useInstallTabFor(sessionId);
  const progress = useClaudeInstallProgress(tab?.phase === 'installing');
  if (!tab || tab.phase !== 'installing') return null;
  const detail = installDetail(progress);
  const promise = 'First launch only. You can draft your first message while this finishes.';
  return (
    <div className="px-2 sm:px-3 pb-1.5">
      <StatusStrip tone="busy" detail={detail ? `${detail} · ${promise}` : promise}>
        <span className="flex items-center gap-3">
          <span className="shrink-0">Installing Claude Code</span>
          <InstallBar progress={progress} label="Installing Claude Code" />
        </span>
      </StatusStrip>
    </div>
  );
}

/** The tab's pane when the install (or the start after it) failed. Close tab is quiet; Try again is the primary. */
export function InstallFailedPane({ tab, visible, onRetry, onClose }: { tab: InstallTab; visible: boolean; onRetry: () => void; onClose: () => void }) {
  // WHY the wording follows the step that failed: a good install followed by a failed start must not say the install failed.
  const title = tab.failedStep === 'install' ? "Couldn't install Claude Code" : "Couldn't start the session";
  const neutral = tab.failedStep === 'install' ? 'Your session could not start without it.' : 'Claude Code is installed, but the session did not open.';
  const shortReason = tab.error && tab.error.length <= 160 && !tab.error.includes('\n') ? tab.error : null;
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center px-4" style={{ visibility: visible ? 'visible' : 'hidden', paddingTop: 'var(--top-chrome-bottom, 3rem)', paddingBottom: 'var(--bottom-chrome-height, 5rem)' }}>
      {/* The shoot's proof the chat screen is up while the pane stands in for the chat itself. */}
      {visible && <ScreenMark name="chat" />}
      <div className="w-full max-w-md">
        <ErrorState
          mode="general"
          title={title}
          // Never invent a cause (error-message-standards): the installer's own sentence is the explainer when short enough to read in the box,
          // otherwise it is folded under Details and the box only says what is known.
          explainer={shortReason ?? neutral}
          details={shortReason ? undefined : tab.error || undefined}
          moreActions={[{ label: 'Close tab', onClick: onClose }]}
          onRetry={onRetry}
        />
      </div>
    </div>
  );
}
