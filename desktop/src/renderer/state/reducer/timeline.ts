import { ChatAction, ChatState, SystemMarker, createSessionChatState } from '../chat-types';
import { pageEventToActions } from '../transcript-page-actions';
import {
  appendAbovePending,
  hasMarker,
  markerAnchor,
  appendSystemMarker,
  matchingCompaction,
  replaceTrailingModelMarker,
} from '../timeline-boundaries';
import { reconcilePageSources, sealFoldedSources } from '../page-source-anchors';
import { addTurnUsage, mergeTotals } from '../session-totals';
import { stopRunningBackground, stopRunningCommands } from '../cc-background';
import { isCompactCommandEcho, markSeen, endTurn } from './shared';
import { sameUserMessage } from './turns';
import type { SessionChatState, TimelineEntry } from '../chat-types';

/** Two devices' clocks may differ by this much when a page's line is matched to a bubble waiting here. */
const CLOCK_SKEW_MS = 5 * 60_000;
/**
 * The screen's entries without the waiting bubbles that a fill's page shows as arrived. WHY: a message whose line was recorded while this screen
 * was not being told (the chat was started again under it) comes back only in the page, and its bubble would stay beside it, saying "Not sure".
 */
function withoutArrived(session: SessionChatState, page: TimelineEntry[]): TimelineEntry[] {
  const before = session.shownBeforeReset;
  if (!before) return session.timeline;
  const fresh = page.flatMap((e) => (e.kind === 'user' && e.uuid && !before.has(e.uuid) ? [e] : []));
  return session.timeline.filter((e) => {
    if (e.kind !== 'user' || !e.pending || e.sendRefused) return true;
    const i = fresh.findIndex((f) => f.sendId ? f.sendId === e.sendId : f.uuid === e.boundUuid || (f.message.timestamp >= e.message.timestamp - CLOCK_SKEW_MS && sameUserMessage(e.message, f.message.content)));
    if (i < 0) return true;
    fresh.splice(i, 1);
    return false;
  });
}

// Reducer cases for rows that are not turns (prompts, cards, dividers) and older history pages.

/** What the live feed brings after a message: a turn's own events. */
const REPLY_EVENTS = new Set(['assistant-text', 'assistant-thinking', 'tool-use', 'tool-result', 'turn-complete']);

/** Host and phone clocks are compared (COMPACTION_COMPLETE): a fast phone must not strand its spinner. */
const CLOCK_SLACK_MS = 120_000;

export function timelineCases(state: ChatState, action: ChatAction, next: ChatState, reduce: (state: ChatState, action: ChatAction) => ChatState): ChatState | undefined {
  switch (action.type) {
    case 'SHOW_PROMPT': {
      let session = next.get(action.sessionId);
      if (!session) {
        session = createSessionChatState();
        next.set(action.sessionId, session);
      }

      // The computer says an open card again and again (session-screens.ts): the same showing changes nothing, answered or not.
      if (action.instance && session.timeline.some((e) => e.kind === 'prompt' && e.prompt.promptId === action.promptId && e.prompt.instance === action.instance)) return state;

      const timeline = appendAbovePending(
        session.timeline.filter((e) => !(e.kind === 'prompt' && e.prompt.promptId === action.promptId)),
        {
          kind: 'prompt',
          prompt: {
            promptId: action.promptId,
            ...(action.instance ? { instance: action.instance } : {}),
            title: action.title,
            description: action.description,
            buttons: action.buttons, defaultIndex: action.defaultIndex,
          },
        },
      );

      next.set(action.sessionId, { ...session, timeline });
      return next;
    }

    case 'COMPLETE_PROMPT': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      const timeline = session.timeline.map((e) => {
        if (e.kind === 'prompt' && e.prompt.promptId === action.promptId) {
          return { ...e, prompt: { ...e.prompt, completed: action.selection } };
        }
        return e;
      });

      next.set(action.sessionId, { ...session, timeline });
      return next;
    }

    case 'DISMISS_PROMPT': {
      const session = next.get(action.sessionId);
      if (!session) return state;

      const timeline = session.timeline.filter(
        (e) => !(e.kind === 'prompt' && e.prompt.promptId === action.promptId && !e.prompt.completed),
      );

      next.set(action.sessionId, { ...session, timeline });
      return next;
    }

    // --- Paged history ------------------------------------
    // Pages carry real TranscriptEvents, so a history card equals a live one.

    case 'HISTORY_PAGE_REQUESTED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, { ...session, history: { ...session.history, loading: true } });
      return next;
    }

    case 'HISTORY_PAGE_FAILED': {
      // Keep the cursor: the sentinel retries on scroll.
      const session = next.get(action.sessionId);
      if (!session) return state;
      const { retrying: _was, ...kept } = session.history;
      next.set(action.sessionId, { ...session, history: { ...kept, loading: false, ...(action.lost ? { failed: true } : {}), ...(action.retrying ? { retrying: true } : {}) } });
      return next;
    }

    case 'HISTORY_PAGE_LOADED': {
      // Create, don't drop: a resumed session's first page can land before its SESSION_INIT, which
      // leaves an existing session intact.
      let session = next.get(action.sessionId) ?? createSessionChatState();
      const sources = reconcilePageSources(session, action.events);
      session = sources.session;

      // Replay the page's events onto a scratch state through the live cases, then prepend. Ids are
      // module counters, so they never collide with what is on screen.
      let scratch: ChatState = new Map();
      // Seeded from the live seenUuids so overlap dedups, and ccBackgroundOutcomes so newer
      // "finished" notices settle older cards.
      scratch.set(action.sessionId, {
        ...createSessionChatState(), seenUuids: new Set(session.seenUuids),
        ccBackgroundOutcomes: session.ccBackgroundOutcomes,
      });
      let predecessorUuid: string | undefined;
      let predecessorToolUseId: string | undefined;
      let compactCommand = false;
      // WHY: a new chat's first page is asked for again as its first line arrives live, so the page can hold the reply before
      // the live feed does. What follows the newest message on screen comes live; drawn from the page it lands above it.
      // Only a screen that has shown no reply yet: one that has may be re-reading history it is missing.
      const newest = session.timeline.some((e) => e.kind === 'assistant-turn') ? undefined
        : session.timeline.reduce<string | undefined>((last, e) => (e.kind === 'user' && !e.pending && e.uuid ? e.uuid : last), undefined);
      let afterNewest = false;
      for (const ev of sources.events) {
        if (ev.type === 'user-message' && !ev.data.parentAgentToolUseId) afterNewest = ev.uuid === newest;
        else if (afterNewest && REPLY_EVENTS.has(ev.type)) continue;
        const compactEcho = ev.type === 'user-message' && !ev.data.parentAgentToolUseId && isCompactCommandEcho(ev.data.text);
        if (ev.type === 'user-message' && !ev.data.parentAgentToolUseId) compactCommand = compactEcho;
        // A command followed by its saved summary proves a compaction; a lone resume summary does not.
        for (const pageAction of pageEventToActions(ev, { restoreCompaction: ev.type === 'compact-summary' && compactCommand })) {
          // Seen uuids suppress overlapping text in scratch, not a newly found boundary.
          if (pageAction.type === 'COMPACTION_COMPLETE' && predecessorUuid
            && markerAnchor(session, predecessorUuid, predecessorToolUseId) && !hasMarker(session, pageAction.markerId)) {
            session = reduce(new Map([[action.sessionId, session]]), { ...pageAction, predecessorUuid, predecessorToolUseId }).get(action.sessionId)!;
          }
          // Tool cards dedup by toolUseId, which scratch cannot see: skip ones the live session holds.
          if (pageAction.type === 'TRANSCRIPT_TOOL_USE' && !pageAction.parentAgentToolUseId
            && session.toolCalls.has(pageAction.toolUseId)) continue;
          // Bookkeeping still replays when the live turn already has this marker.
          if (pageAction.type === 'COMPACTION_COMPLETE' && hasMarker(session, pageAction.markerId)) continue;
          // A move's divider that is new to a screen already holding the message before it goes after that message;
          // left to the page it would be put above everything on screen.
          if (ev.type === 'chat-moved' && pageAction.type === 'AGY_NOTE' && predecessorUuid && !hasMarker(session, pageAction.markerId)) {
            const anchor = markerAnchor(session, predecessorUuid);
            if (anchor) {
              const marker = { id: pageAction.markerId, timestamp: pageAction.timestamp, label: pageAction.label, variant: 'info' as const };
              session = { ...session, ...appendSystemMarker(session, marker, false, anchor) };
              continue;
            }
          }
          scratch = reduce(scratch, pageAction);
        }
        if (!compactEcho) {
          // (the next move follows this divider, not the message before both)
          predecessorUuid = ev.type === 'chat-moved' ? `chat-moved-${ev.uuid}` : ev.uuid;
          predecessorToolUseId = ev.type === 'tool-use' || ev.type === 'tool-result' ? ev.data.toolUseId : undefined;
        }
        if (ev.type === 'compact-summary') compactCommand = false;
      }
      // Reap on scratch before merging: live tool ids must survive.
      const replayed = scratch.get(action.sessionId)!;
      sealFoldedSources(replayed, sources.folded);
      const interrupted = action.reconcileInterrupted ? replayed.activeTurnToolIds : new Set(action.reconcileInterruptedToolIds ?? []);
      // WHY not "while this was running": a call still waiting for a Yes looks the same in the record, and it never ran.
      const endedSess = interrupted.size
        ? { ...replayed, ...endTurn({ ...replayed, activeTurnToolIds: interrupted }, 'Session was interrupted before this finished, so it may not have run') }
        : replayed;
      // Background work launched before this Claude Code process died with it; a recorded end wins.
      const launchedBefore = action.reconcileInterrupted
        ? () => true
        : (id: string) => (action.reconcileInterruptedToolIds ?? []).includes(id);
      const pageSess = action.reconcileInterrupted || action.reconcileInterruptedToolIds?.length
        ? {
          ...endedSess,
          toolCalls: stopRunningBackground(endedSess.toolCalls, launchedBefore),
          backgroundCommands: stopRunningCommands(endedSess.backgroundCommands, launchedBefore),
        }
        : endedSess;
      // No Claude Code process of ours is attached (view only): what this page left "running" reads
      // stopped. Only this page's cards.
      const viewOnly = action.reconcileBackground
        ? {
          ...pageSess,
          toolCalls: stopRunningBackground(pageSess.toolCalls, () => true),
          backgroundCommands: stopRunningCommands(pageSess.backgroundCommands, () => true),
        }
        : pageSess;
      next.set(action.sessionId, {
        ...session,
        shownBeforeReset: undefined,
        timeline: [...viewOnly.timeline.filter((e) => !(e.kind === 'system-marker' && hasMarker(session, e.marker.id))), ...withoutArrived(session, viewOnly.timeline)], // the filter: dividers have no uuid, so the replay would draw a live one twice
        // Page first, so live entries win.
        toolCalls: new Map([...viewOnly.toolCalls, ...session.toolCalls]),
        toolGroups: new Map([...viewOnly.toolGroups, ...session.toolGroups]),
        assistantTurns: new Map([...viewOnly.assistantTurns, ...session.assistantTurns]),
        seenUuids: new Set([...session.seenUuids, ...viewOnly.seenUuids]),
        ccBackgroundOutcomes: { ...viewOnly.ccBackgroundOutcomes, ...session.ccBackgroundOutcomes },
        // A live delivery notice wins.
        ...(viewOnly.peerDeliveries ? { peerDeliveries: { ...viewOnly.peerDeliveries, ...session.peerDeliveries } } : {}),
        // Older page first; a live entry wins.
        backgroundCommands: { ...viewOnly.backgroundCommands, ...session.backgroundCommands },
        // Fold in what the page counted, or a resumed session shows no totals.
        totals: mergeTotals(session.totals, viewOnly.totals),
        // Deliberately the live value: an older page's occupancy would roll the gauge back.
        contextUsedOverride: session.contextUsedOverride,
        // A saved provider error is carried over only on the FIRST page of an empty reopened chat
        // that ended in 'error'.
        ...(viewOnly.attentionState === 'error' && session.timeline.length === 0
          && session.attentionState === 'ok' && !session.isThinking
          ? { attentionState: 'error' as const, errorMessage: viewOnly.errorMessage,
              errorCode: viewOnly.errorCode, errorKind: viewOnly.errorKind }
          : {}),
        // Carried like the error above: from the newest page of a freshly reopened chat.
        ...(viewOnly.unfinishedReply && session.timeline.length === 0 && !session.isThinking
          ? { unfinishedReply: viewOnly.unfinishedReply }
          : {}),
        history: { cursor: action.cursor, hasMore: action.hasMore, loading: false },
      });
      return next;
    }

    // /cost and /usage card.
    case 'SHOW_USAGE_CARD': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(session.timeline, { kind: 'usage-card', snapshot: action.snapshot }),
      });
      return next;
    }

    case 'USAGE_CARD_LIMITS': {
      const session = next.get(action.sessionId);
      if (!session?.timeline.some((e) => e.kind === 'usage-card' && e.snapshot.entryId === action.entryId)) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: session.timeline.map((e) => (e.kind === 'usage-card' && e.snapshot.entryId === action.entryId ? { ...e, snapshot: { ...e.snapshot, ...action.limits } } : e)),
      });
      return next;
    }

    // /compact: spinner card and pending flag. Completion is detected from the transcript.
    case 'COMPACTION_PENDING': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Replaying a start must not move the spinner or restart its clock.
      if (session.compactionPending?.id === action.cardId) return state;
      const filtered = session.timeline.filter((e) => e.kind !== 'compacting');
      const startedAt = action.timestamp ?? Date.now();
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(filtered, { kind: 'compacting', id: action.cardId, startedAt }),
        compactionPending: { id: action.cardId, startedAt, beforeContextTokens: action.beforeContextTokens,
          ...(action.awaitsResult ? { awaitsResult: true } : {}), ...(action.hostOwned ? { hostOwned: true } : {}) },
      });
      return next;
    }

    case 'COMPACTION_CANCELLED': {
      const session = next.get(action.sessionId);
      if (!session || !matchingCompaction(session, action.operationId)) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: session.timeline.filter((e) => e.kind !== 'compacting' || (!!session.compactionPending?.id && e.id !== session.compactionPending.id)),
        compactionPending: null,
      });
      return next;
    }

    // Compaction done: replace the spinner with a marker but keep the earlier timeline, which
    // ChatView fades as archived.
    case 'COMPACTION_COMPLETE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // "Resume from summary" raises a spinner with no host operation: a boundary written after it
      // began ends it. A host-owned spinner ends only by its operation.
      const matchesPending = matchingCompaction(session, action.operationId, action.recorded === true)
        || (action.ccTrigger === 'manual' && action.operationId === undefined && !!session.compactionPending
          && !session.compactionPending.hostOwned && (action.timestamp ?? 0) + CLOCK_SLACK_MS >= session.compactionPending.startedAt);
      // A failure belongs to its own operation; a recorded success may restore a boundary without it.
      if (action.aborted ? !matchesPending : !session.compactionPending && !action.auto && !action.recorded) return state;
      const timeline = matchesPending ? session.timeline.filter(entry => entry.kind !== 'compacting'
        || (!!session.compactionPending?.id && entry.id !== session.compactionPending.id)) : session.timeline;
      const pending = matchesPending ? null : session.compactionPending;
      if (hasMarker(session, action.markerId)) {
        if (!matchesPending) return state;
        next.set(action.sessionId, { ...session, timeline, compactionPending: pending });
        return next;
      }
      // The harness's figure wins (native has no other); the fallback is Claude Code's statusline.
      const before = action.beforeContextTokens ?? (matchesPending ? session.compactionPending?.beforeContextTokens : null) ?? null;
      const after = action.afterContextTokens;
      let label: string;
      if (action.aborted) {
        label = 'Summarizing may have failed';
      } else if (before != null && after != null && before > after) {
        const freed = before - after;
        label = `${action.ccTrigger === 'auto' ? 'Summarized automatically' : 'Summarized'} · freed ${freed.toLocaleString()} tokens`;
      } else {
        label = action.ccTrigger === 'auto' ? 'Summarized automatically' : 'Conversation summarized';
      }
      const marker: SystemMarker = {
        id: action.markerId, timestamp: action.timestamp ?? Date.now(), label,
        // A failed attempt removed no context.
        variant: action.aborted ? 'info' : 'compact',
        ...(action.summary ? { summary: action.summary } : {}),
        ...(action.retainedFromUuid !== undefined ? { retainedFromUuid: action.retainedFromUuid } : {}),
      };
      // Summarizing is not turn completion: the logical turn goes on.
      next.set(action.sessionId, { ...session,
        ...appendSystemMarker({ ...session, timeline }, marker, action.recorded,
          action.predecessorUuid ? markerAnchor(session, action.predecessorUuid, action.predecessorToolUseId) : undefined), compactionPending: pending });
      return next;
    }

    // Re-base the context gauge and count the summary's cost: no turn completes for either.
    case 'NATIVE_HISTORY_REWRITTEN': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // addTurnUsage is not idempotent; the override is.
      const alreadyCounted = session.seenUuids.has(action.uuid);
      const totals = alreadyCounted || !action.usage
        ? session.totals
        : addTurnUsage(session.totals, action.usage);
      // A re-delivery must not roll the gauge back past a later measured turn: the uuid is recorded
      // for every rewrite, /clear included.
      const override = alreadyCounted ? session.contextUsedOverride : action.contextUsedTokens;
      // Return the original state so the snapshot keeps its identity.
      if (totals === session.totals && alreadyCounted) return state;
      next.set(action.sessionId, {
        ...session,
        totals,
        seenUuids: alreadyCounted ? session.seenUuids : markSeen(session, action.uuid),
        contextUsedOverride: override,
      });
      return next;
    }

    // "Couldn't compact / clear" card: on screen only, one per command, above any pending bubble.
    case 'CONTROL_FAILURE_CARD': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      const id = `control-failure-${action.op}`;
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(session.timeline.filter((e) => e.kind !== 'control-failure' || e.id !== id),
          { kind: 'control-failure', id, op: action.op, ...(action.why ? { why: action.why } : {}), ...(action.detail ? { detail: action.detail } : {}), ...(action.clearsBefore ? { clearsBefore: action.clearsBefore } : {}) }),
      });
      return next;
    }

    case 'CONTROL_FAILURE_CLEARED': {
      const session = next.get(action.sessionId);
      const id = `control-failure-${action.op}`;
      if (!session || !session.timeline.some((e) => e.kind === 'control-failure' && e.id === id)) return state;
      next.set(action.sessionId, { ...session, timeline: session.timeline.filter((e) => e.kind !== 'control-failure' || e.id !== id) });
      return next;
    }

    // /copy picker card.
    case 'SHOW_COPY_PICKER': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: appendAbovePending(session.timeline, { kind: 'copy-picker', id: action.id, options: action.options }),
      });
      return next;
    }

    case 'DISMISS_COPY_PICKER': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, {
        ...session,
        timeline: session.timeline.filter((e) => !(e.kind === 'copy-picker' && e.id === action.id)),
      });
      return next;
    }

    // /clear: a thin divider and a turn reset (Claude Code's context is reset via the PTY).
    // toolCalls/toolGroups are kept: results can still arrive before the PTY reset lands.
    case 'CLEAR_TIMELINE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // The same divider delivered twice is drawn once.
      const id = action.markerId;
      if (id !== undefined && hasMarker(session, id)) return state;
      next.set(action.sessionId, {
        ...session,
        ...endTurn(session),
        // APPEND the boundary: clearing resets the model's context, not what the user can read.
        // No marker without an id (a live native `context-clear`; the record's `clear` line draws it).
        // The filter: a new line is the answer a lost-connection clear waits for; a replayed one is not.
        timeline: id === undefined ? session.timeline : appendAbovePending(
          session.timeline.filter((e) => e.kind !== 'control-failure' || e.why !== 'unanswered' || e.clearsBefore?.includes(id)),
          { kind: 'system-marker', marker: { id, timestamp: action.timestamp, label: 'Conversation cleared', variant: 'clear' } }),
      });
      return next;
    }

    // A recorded model switch. Never touches isThinking: a switch produces no turn.
    case 'MODEL_SWITCH_MARKER': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (hasMarker(session, action.markerId)) return state;
      const marker = { id: action.markerId, timestamp: action.timestamp, label: action.label, variant: 'model' as const };
      const timeline = replaceTrailingModelMarker(session, marker);
      next.set(action.sessionId, timeline ? { ...session, timeline } : { ...session, ...appendSystemMarker(session, marker) });
      return next;
    }

    default:
      return undefined;
  }
}
