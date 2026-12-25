// Each chat's status dot (own events, other windows', computer summaries), the "waiting on you" sound, and this window's report.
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
  // Unseen reply, still running, last message time.
  const sessionSummaries = useSessionSummaries();
  const sessionAttention = useSessionAttention(sessions, sessionSummaries);
  // ONE subscription for all failure dots.
  const unseenFailureIds = useSyncExternalStore(subscribeUnseenFailures, getUnseenFailureIds, getUnseenFailureIds);
  const attentionSummary = useAttentionSummary();
  // A phone holds messages only for watched chats; other dots come from summaries.
  const phoneSummaries = useOlderComputerReady(isRemoteMode() ? sessionSummaries : null, sessionId);
  // A phone also learns from the summary that a chat started.
  useEffect(() => {
    if (!phoneSummaries) return;
    registry.dispatch({ type: 'started', ids: startedFromSummaries(phoneSummaries, registry.get().started) });
  }, [phoneSummaries]);
  const sessionStatuses = useStableStatuses(useMemo(() => {
    const m = new Map<string, SessionStatusColor>();
    for (const [id, info] of sessionAttention) m.set(id, info.status);
    // Other windows' chats: main's summary, else the attention map (mergePeerSessionStatuses).
    const merged = mergePeerSessionStatuses({
      base: m,
      localSessionIds: new Set<string>(sessions.map((s: any) => s.id)),
      windowDirectory,
      summaryPerSession: attentionSummary.perSession,
      attentionMap: attentionMap,
    });
    const withSummaries = mergeSummaryStatuses({ base: merged, sessionIds: sessions.map((s: any) => s.id), summaries: phoneSummaries });
    // After both merges: an unseen failure is amber unless red.
    return withFailureDots(withSummaries, unseenFailureIds);
  }, [sessionAttention, attentionSummary, sessions, windowDirectory, attentionMap, phoneSummaries, unseenFailureIds]));

  useAttentionSound(sessions, sessionStatuses, !!phoneSummaries, sessionSummaries);
  // The computer decides when to chime.
  useEffect(() => window.claude.on.attentionChime?.(() => playSound('ready')), []);

  // Report only this window's own chats: a peer placeholder would overwrite the owner's green (last report wins).
  const lastAttentionReportedRef = useRef<Map<string, { attentionState: AttentionState; awaitingApproval: boolean; status: SessionStatusColor }>>(new Map());
  useEffect(() => {
    const prev = lastAttentionReportedRef.current;
    const currentIds = new Set<string>();
    for (const s of sessions) {
      const sid = s.id;
      const info = sessionAttention.get(sid);
      if (!info) continue;
      currentIds.add(sid);
      // The merged colour, so the buddy shows this window's failure notices too.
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
