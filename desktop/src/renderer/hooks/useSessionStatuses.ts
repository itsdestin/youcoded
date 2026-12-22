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
  // Tranche 1: sessionStatuses now derives from the cached selector — AppInner
  // re-renders only when a triple changes, not on every dispatch (see
  // useSessionAttention). sessionStatuses keeps its old shape for HeaderBar.
  // The computer's own word on every conversation (card #232): is a finished reply unseen, is something still running, when was the last message.
  const sessionSummaries = useSessionSummaries();
  const sessionAttention = useSessionAttention(sessions, sessionSummaries);
  // ONE subscription for every chat's failure dot (waiting-notice T2): the set is replaced only when a failure is raised or seen.
  const unseenFailureIds = useSyncExternalStore(subscribeUnseenFailures, getUnseenFailureIds, getUnseenFailureIds);
  const attentionSummary = useAttentionSummary();
  // WHY (one-core R5-3): a phone watches only the conversation on its screen and a few it looked at lately, so every other
  // conversation's dot (and the attention sound, which reads the dots) comes from the computer's per-session summary, not from events
  // this screen no longer receives. Null on the computer's own windows, which draw the rest of a dot from the events they get.
  const phoneSummaries = useOlderComputerReady(isRemoteMode() ? sessionSummaries : null, sessionId);
  // A phone learns a session has STARTED from the computer's summary too (one-core sync-fix2): the first-hook event and the "initialized" broadcast reach only a phone that was
  // connected and watching at that moment, and the list/created announcements carry the flag only as of when they were sent.
  useEffect(() => {
    if (!phoneSummaries) return;
    registry.dispatch({ type: 'started', ids: startedFromSummaries(phoneSummaries, registry.get().started) });
  }, [phoneSummaries]);
  const sessionStatuses = useStableStatuses(useMemo(() => {
    const m = new Map<string, SessionStatusColor>();
    for (const [id, info] of sessionAttention) m.set(id, info.status);
    // WHY (2026-09-07, Destin: "status lights properly displayed across
    // windows"): a peer-window session has no transcript events in this
    // renderer at all, so nothing here can derive its colour locally — the
    // switcher's "sessions in other windows" rows read gray/Inactive whatever
    // the truth. Two cross-window feeds can answer, and they are NOT
    // equivalent:
    //   1. attentionSummary — main's merge of every window's own derived dot
    //      colour, pushed ~100ms after any change. Carries the colour itself,
    //      green and blue included. Authoritative; the buddy pill already uses it.
    //   2. attentionMap — "needs attention" STATES on the 10s status
    //      push. Can only ever say red or amber, and is up to 10s stale, but it
    //      survives places the summary doesn't run (remote browsers, and the
    //      instant before this window's first summary arrives).
    // So: summary first, attentionMap as the fallback. A session THIS window
    // owns always keeps its local derivation. Precedence lives in the pure
    // mergePeerSessionStatuses so it can be pinned by tests.
    const merged = mergePeerSessionStatuses({
      base: m,
      localSessionIds: new Set<string>(sessions.map((s: any) => s.id)),
      windowDirectory,
      summaryPerSession: attentionSummary.perSession,
      attentionMap: attentionMap,
    });
    const withSummaries = mergeSummaryStatuses({ base: merged, sessionIds: sessions.map((s: any) => s.id), summaries: phoneSummaries });
    // WHY its own step AFTER both merges (review 2, B1): mergeSummaryStatuses hands back its input untouched when `summaries`
    // is null (always so on the computer's own window), so a dot added before it would be skipped there. A failure the person
    // has not seen is red whatever the chat's own colour is.
    return withFailureDots(withSummaries, unseenFailureIds);
  }, [sessionAttention, attentionSummary, sessions, windowDirectory, attentionMap, phoneSummaries, unseenFailureIds]));

  // Play the 'attention' sound when any session transitions to red (awaiting approval). WHY once per burst on a phone: a reconnect
  // can report many already-waiting sessions at once; see useAttentionSound. The computer's windows are unchanged.
  useAttentionSound(sessions, sessionStatuses, !!phoneSummaries);
  // The 'ready' sound: the computer says when (card #232, main/reply-attention.ts): once per burst, never for a reply being watched as it
  // lands, and to one window only.
  useEffect(() => window.claude.on.attentionChime?.(() => playSound('ready')), []);

  // Attention reporter effect: pushes per-session attention state + the
  // derived dot color to main whenever sessionAttention changes. Main
  // aggregates across all windows and broadcasts
  // session:attention-summary so buddy surfaces can render the same dots.
  //
  // A ref-based diff ensures we only report when state actually changes —
  // the selector already collapses no-op dispatches, and we compare the
  // derived triple before sending as a second guard. Session removal sends
  // { clear: true } so main drops stale entries.
  //
  // Tranche 1: the triple (attentionState, awaitingApproval, status) now
  // comes from the useSessionAttention selector rather than being re-derived
  // here from chatStateMap + sessionStatuses.
  //
  // Stays a REACT EFFECT (not a store subscription) and is declared here (not
  // where the ref is) because it must observe the post-render selector output
  // — running it before sessionAttention is computed would read `undefined`.
  //
  // WHY (2026-09-07) this reports only sessions THIS window owns: sessionAttention
  // also holds placeholder entries for peer-window sessions (App dispatches
  // ATTENTION_STATE_CHANGED for every id in the 10s attentionMap, whoever owns
  // it), and those placeholders can only ever derive gray/red/amber — they have
  // no transcript, so they never know "green". Main's aggregate is keyed by
  // session id across all windows, last report wins, so reporting them let a
  // non-owner's stale gray overwrite the owner's green in the very feed the
  // switcher now reads. One session, one reporter: its owner.
  const lastAttentionReportedRef = useRef<Map<string, { attentionState: AttentionState; awaitingApproval: boolean; status: SessionStatusColor }>>(new Map());
  useEffect(() => {
    const prev = lastAttentionReportedRef.current;
    const currentIds = new Set<string>();
    for (const s of sessions) {
      const sid = s.id;
      const info = sessionAttention.get(sid);
      if (!info) continue;
      currentIds.add(sid);
      // Thread the same dot color the main switcher renders for this
      // session so the buddy pill's dot is visually identical.
      const next = { attentionState: info.attentionState, awaitingApproval: info.awaitingApproval, status: info.status };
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
  }, [sessionAttention, sessions]);

  return { sessionSummaries, sessionStatuses };
}
