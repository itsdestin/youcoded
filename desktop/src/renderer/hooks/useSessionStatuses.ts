// Each chat's status dot (this window's own events, the other windows' and the computer's summaries), the sound when one
// starts waiting on you, and this window's report of its own chats to the computer.
import { useEffect, useRef, useMemo, useSyncExternalStore } from 'react';
import { getUnseenFailureIds, subscribeUnseenFailures } from '../state/chat-notice-store';
import { useSessionAttention, mergePeerSessionStatuses, mergeSummaryStatuses, withFailureDots, useStableStatuses } from './useSessionAttention';
import { useAttentionSummary } from './useAttentionSummary';
import { useOlderComputerReady, useSessionSummaries } from './useSessionSummaries';
import { useAttentionSound } from './useAttentionSound';
import { startedFromSummaries } from '../state/startup-dialog-store';
import type { AttentionState } from '../../shared/types';
import { isRemoteMode } from '../platform';
import type { SessionStatusColor } from '../components/StatusDot';
import { playSound } from '../utils/sounds';
import type { SessionRegistry } from './useSessionRegistry';

export function useSessionStatuses({ sessionId, sessions, registry, windowDirectory, attentionMap }: {
  sessionId: string | null;
  sessions: any[];
  registry: SessionRegistry;
  windowDirectory: any;
  attentionMap: Record<string, string>;
}) {
  // The computer's word on every chat: an unseen reply, something still running, when the last message was.
  const sessionSummaries = useSessionSummaries();
  const sessionAttention = useSessionAttention(sessions, sessionSummaries);
  // ONE subscription for every chat's failure dot (waiting-notice T2): the set is replaced only when a failure is raised or seen.
  const unseenFailureIds = useSyncExternalStore(subscribeUnseenFailures, getUnseenFailureIds, getUnseenFailureIds);
  const attentionSummary = useAttentionSummary();
  // A phone holds messages only for the chats it watches, so the other dots (and the sound) come from the computer's summaries.
  const phoneSummaries = useOlderComputerReady(isRemoteMode() ? sessionSummaries : null, sessionId);
  // A phone also learns from the summary that a chat has started: the event reaches only a screen watching at that moment.
  useEffect(() => {
    if (!phoneSummaries) return;
    registry.dispatch({ type: 'started', ids: startedFromSummaries(phoneSummaries, registry.get().started) });
  }, [phoneSummaries]);
  const sessionStatuses = useStableStatuses(useMemo(() => {
    const m = new Map<string, SessionStatusColor>();
    for (const [id, info] of sessionAttention) m.set(id, info.status);
    // Another window's chat has no messages here. Its colour comes from main's cross-window summary, else the slower attention
    // map (mergePeerSessionStatuses); this window's own chats keep their own.
    const merged = mergePeerSessionStatuses({
      base: m,
      localSessionIds: new Set<string>(sessions.map((s: any) => s.id)),
      windowDirectory,
      summaryPerSession: attentionSummary.perSession,
      attentionMap: attentionMap,
    });
    const withSummaries = mergeSummaryStatuses({ base: merged, sessionIds: sessions.map((s: any) => s.id), summaries: phoneSummaries });
    // WHY after both merges: the summary merge returns its input untouched on the computer's window. An unseen failure is amber, unless the chat is red.
    return withFailureDots(withSummaries, unseenFailureIds);
  }, [sessionAttention, attentionSummary, sessions, windowDirectory, attentionMap, phoneSummaries, unseenFailureIds]));

  useAttentionSound(sessions, sessionStatuses, !!phoneSummaries, sessionSummaries);
  // The computer says when to chime: once per burst, never for a reply being watched, to one window.
  useEffect(() => window.claude.on.attentionChime?.(() => playSound('ready')), []);

  // Reports this window's chats' dots to main, only on change. WHY only its own: a peer's placeholder can only be gray, red or
  // amber, and last report wins, so it would overwrite the owner's green. An effect, to see the rendered values.
  const lastAttentionReportedRef = useRef<Map<string, { attentionState: AttentionState; awaitingApproval: boolean; status: SessionStatusColor }>>(new Map());
  useEffect(() => {
    const prev = lastAttentionReportedRef.current;
    const currentIds = new Set<string>();
    for (const s of sessions) {
      const sid = s.id;
      const info = sessionAttention.get(sid);
      if (!info) continue;
      currentIds.add(sid);
      // The merged colour: only this window knows of a failure notice it raised, and the buddy must show it too.
      const next = { attentionState: info.attentionState, awaitingApproval: info.awaitingApproval, status: sessionStatuses.get(sid) ?? info.status };
      const last = prev.get(sid);
      if (!last
        || last.attentionState !== next.attentionState
        || last.awaitingApproval !== next.awaitingApproval
        || last.status !== next.status
      ) {
        window.claude.attention.report({ sessionId: sid, ...next });
        prev.set(sid, next);
      }
    }
    for (const sid of prev.keys()) {
      if (!currentIds.has(sid)) {
        window.claude.attention.report({ sessionId: sid, clear: true });
        prev.delete(sid);
      }
    }
  }, [sessionAttention, sessionStatuses, sessions]);

  return { sessionSummaries, sessionStatuses };
}
