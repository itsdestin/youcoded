import { useCallback, useMemo } from 'react';
import type React from 'react';
import { dispatchSlashCommand, type DispatcherCallbacks, type DispatcherResult, type ViewMode } from '../state/slash-command-dispatcher';
import { useAgySide } from '../state/agy-side-store';
import { agyGroupFor, type AgyUsage } from '../../shared/agy-usage';
import type { ChatAction } from '../state/chat-types';
import type { SyncWarning } from '../../main/sync-state';

// What App hands the StatusBar, made stable across renders.
//
// WHY (2026-09-16 audit W21): App built the bar's `statusData` object and its
// handlers inline in JSX, so every one of the shell's ~60 state changes — a
// toast, a popup, a drawer — re-rendered the 1,700-line bar whether or not
// anything it shows had changed, and React.memo on the bar could never hit.
// The projection is memoised on the seven values the bar actually reads; the
// slash dispatcher keeps reading the chat-state MAP through its ref (never in
// the dependency list — chat state must not re-create the handler per token).

/** The slice of App's status feed the bar's projection reads. */
export interface StatusFeed<S> {
  usage: any;
  chatgptUsage: any;
  /** The Antigravity plan's limits, one entry per model group. */
  agyUsage?: AgyUsage | null;
  updateStatus: any;
  announcement: any;
  contextMap: Record<string, number>;
  gitBranchMap: Record<string, string>;
  sessionStatsMap: Record<string, S>;
  syncWarnings: SyncWarning[] | null;
  copyingBackendIds?: string[];
}

export function useStatusBarData<S>(feed: StatusFeed<S>, sessionId: string | null, onChatGptPlan: boolean, isAntigravity = false) {
  // WHY looked up here: an Antigravity limit belongs to a GROUP of models, so switching the chat's model can change which numbers are right.
  const agyFamily = useAgySide(isAntigravity ? sessionId : null).config?.family.name;
  // WHY null, never Claude's numbers, when the group is unknown: another plan's percentages under this chat would be false.
  const usage = isAntigravity ? agyGroupFor(feed.agyUsage, agyFamily) : onChatGptPlan ? feed.chatgptUsage : feed.usage;
  const contextPercent = sessionId ? (feed.contextMap[sessionId] ?? null) : null;
  const gitBranch = sessionId ? (feed.gitBranchMap[sessionId] ?? null) : null;
  const sessionStats: S | null = sessionId ? (feed.sessionStatsMap[sessionId] ?? null) : null;
  const { updateStatus, announcement, syncWarnings, copyingBackendIds } = feed;
  return useMemo(
    () => ({ usage, updateStatus, announcement, contextPercent, gitBranch, sessionStats, syncWarnings, copyingBackendIds }),
    [usage, updateStatus, announcement, contextPercent, gitBranch, sessionStats, syncWarnings, copyingBackendIds],
  );
}

/** The bar's popup-dispatched slash commands (/usage, /config …). */
export function useStatusBarDispatch(a: {
  sessionId: string | null;
  view: ViewMode;
  /** The active session's provider; a native session defers UI effects to the runtime. */
  provider: string | undefined;
  dispatch: React.Dispatch<ChatAction>;
  /** Read at dispatch time, never a dependency — see the header. */
  chatStateMapRef: { current: Map<string, { timeline: any[] }> };
  runSlashResult: (sid: string, result: DispatcherResult) => boolean;
  callbacks: DispatcherCallbacks;
}): (input: string) => void {
  const { sessionId, view, provider, dispatch, chatStateMapRef, runSlashResult, callbacks } = a;
  return useCallback((input: string) => {
    if (!sessionId) return;
    // Pass live timeline (drawer paths pass []) so future popup-dispatched commands
    // that inspect history can read it without rewiring this wrapper.
    const timeline = chatStateMapRef.current.get(sessionId)?.timeline ?? [];
    const result = dispatchSlashCommand({
      raw: input,
      sessionId,
      view,
      files: [],
      dispatch,
      timeline,
      callbacks,
      deferUiEffectsToRuntime: provider === 'native' || provider === 'antigravity',
    });
    // Forward alsoSendToPty so Claude Code itself runs the command. We deliberately skip the
    // USER_PROMPT optimistic bubble that InputBar dispatches — for /compact and /clear, the
    // COMPACTION_PENDING / CLEAR_TIMELINE reducer actions already update the timeline, so a
    // USER_PROMPT bubble would render redundantly alongside them.
    runSlashResult(sessionId, result);
  }, [sessionId, view, provider, dispatch, chatStateMapRef, runSlashResult, callbacks]);
}
