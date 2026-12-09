// How far the Claude Code install has got, as the screens read it (Install on Start redesign, 2026-12-09).
// Main pushes ClaudeInstallProgress frames (shared/claude-install-types.ts) from watching the download; this turns them into
// the words and the bar. NOTHING is guessed: with no total the bar sweeps and only the MB received are shown; with nothing seen
// there is no number at all.
import { useEffect, useState } from 'react';
import { MB } from '../../shared/format-bytes';
import { NO_INSTALL_PROGRESS, type ClaudeInstallProgress } from '../../shared/claude-install-types';

/** Megabytes for people: "84 of 212 MB", "84 MB", or null when nothing has been seen. */
export function installDetail(p: ClaudeInstallProgress): string | null {
  if (p.receivedBytes == null) return null;
  const got = Math.floor(p.receivedBytes / MB);
  if (p.totalBytes == null || p.totalBytes <= 0) return `${got} MB`;
  return `${got} of ${Math.round(p.totalBytes / MB)} MB`;
}
/** 0-100 for a bar, or null when the bar cannot be honest (then it sweeps). */
export function installPercent(p: ClaudeInstallProgress): number | null {
  if (p.receivedBytes == null || p.totalBytes == null || p.totalBytes <= 0) return null;
  return Math.max(0, Math.min(100, (p.receivedBytes / p.totalBytes) * 100));
}

/** Subscribes while `active`. A closing frame (running:false) clears the numbers, so a second install starts from nothing. */
export function useClaudeInstallProgress(active: boolean): ClaudeInstallProgress {
  const [p, setP] = useState<ClaudeInstallProgress>(NO_INSTALL_PROGRESS);
  useEffect(() => {
    if (!active) { setP(NO_INSTALL_PROGRESS); return; }
    const off = (window as any).claude?.claudeCode?.onInstallProgress?.((next: ClaudeInstallProgress) => setP(next ?? NO_INSTALL_PROGRESS));
    return () => { try { off?.(); } catch { /* benign: already gone */ } };
  }, [active]);
  return p;
}
