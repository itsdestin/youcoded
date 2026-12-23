import { useChatStore } from '../state/chat-context';
import { useCallback, useMemo } from 'react';
import type React from 'react';
import { dispatchSlashCommand, type DispatcherCallbacks, type DispatcherResult, type ViewMode } from '../state/slash-command-dispatcher';
import { useAgySide } from '../state/agy-side-store';
import { agyGroupFor, type AgyUsage } from '../../shared/agy-usage';
import type { ChatAction } from '../state/chat-types';
import type { SyncWarning } from '../../main/sync-state';

// What App hands the StatusBar, memoized on what the bar reads so unrelated shell state does not re-render it. The slash
// dispatcher reads the chat-state map through its ref, never as a dependency.

export interface StatusFeed<S> {
  usage: any;
  chatgptUsage: any;
  /** Antigravity plan limits per model group. */
  agyUsage?: AgyUsage | null;
  updateStatus: any;
  announcement: any;
  contextMap: Record<string, number>;
  gitBranchMap: Record<string, string>;
  sessionStatsMap: Record<string, S>;
  syncWarnings: SyncWarning[] | null;
  copyingBackendIds?: string[];
}

export function useStatusBarData<S>(feed: StatusFeed<S>, sessionId: string | null, onChatGptPlan: boolean, isAntigravity = false, watched = false, watchedStatus: { contextPercent: number | null; gitBranch: string | null; sessionStats: unknown; usage: unknown; chatgptUsage: unknown } | null = null) {
  // Antigravity limits are per model group.
  const agyFamily = useAgySide(isAntigravity ? sessionId : null).config?.family.name;
  // WHY `watched` never reads this device's feed (Destin, mesh parity audit row 24): this device's status feed describes THIS device's own chats and its own account's plan windows.
  // For a chat another device runs it would show the wrong device's numbers, silently. Destin, watching deck W-13: full parity - the numbers shown are the ones the device RUNNING the chat sent
  // for it (`watchedStatus`); until the first set has arrived (and while that device is unreachable) none are shown.
  // Null, never Claude's numbers, when the group is unknown.
  const usage = watched ? ((onChatGptPlan ? watchedStatus?.chatgptUsage : watchedStatus?.usage) ?? null) as typeof feed.usage : isAntigravity ? agyGroupFor(feed.agyUsage, agyFamily) : onChatGptPlan ? feed.chatgptUsage : feed.usage;
  const contextPercent = watched ? (watchedStatus?.contextPercent ?? null) : sessionId ? (feed.contextMap[sessionId] ?? null) : null;
  const gitBranch = watched ? (watchedStatus?.gitBranch ?? null) : sessionId ? (feed.gitBranchMap[sessionId] ?? null) : null;
  const sessionStats: S | null = watched ? ((watchedStatus?.sessionStats ?? null) as S | null) : sessionId ? (feed.sessionStatsMap[sessionId] ?? null) : null;
  const { updateStatus, announcement, syncWarnings, copyingBackendIds } = feed;
  return useMemo(
    () => ({ usage, updateStatus, announcement, contextPercent, gitBranch, sessionStats, syncWarnings, copyingBackendIds }),
    [usage, updateStatus, announcement, contextPercent, gitBranch, sessionStats, syncWarnings, copyingBackendIds],
  );
}

export function useStatusBarDispatch(a: {
  sessionId: string | null;
  view: ViewMode;
  /** A native session defers UI effects to the runtime. */
  provider: string | undefined;
  dispatch: React.Dispatch<ChatAction>;
  runSlashResult: (sid: string, result: DispatcherResult) => boolean;
  callbacks: DispatcherCallbacks;
}): (input: string) => void {
  const { sessionId, view, provider, dispatch, runSlashResult, callbacks } = a;
  const chatStore = useChatStore();
  return useCallback((input: string) => {
    if (!sessionId) return;
    // Live timeline, for commands that inspect history.
    const timeline = chatStore.getState().get(sessionId)?.timeline ?? [];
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
    // Claude Code runs the command itself. No optimistic USER_PROMPT bubble: the compaction/clear actions already update the timeline.
    runSlashResult(sessionId, result);
  }, [sessionId, view, provider, dispatch, chatStore, runSlashResult, callbacks]);
}
