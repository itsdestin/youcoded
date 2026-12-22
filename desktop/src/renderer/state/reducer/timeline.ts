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
import { reconcilePageSources } from '../page-source-anchors';
import { addTurnUsage, mergeTotals } from '../session-totals';
import { stopRunningBackground, stopRunningCommands } from '../cc-background';
import { isCompactCommandEcho, markSeen, endTurn } from './shared';

// Reducer cases for rows that are not turns (prompts, cards, dividers) and older history pages.

/** The computer's time and a phone's own clock are compared in one place (COMPACTION_COMPLETE); a phone running slightly ahead must not strand its spinner. */
const CLOCK_SLACK_MS = 120_000;

export function timelineCases(state: ChatState, action: ChatAction, next: ChatState, reduce: (state: ChatState, action: ChatAction) => ChatState): ChatState | undefined {
  switch (action.type) {
    case 'SHOW_PROMPT': {
      let session = next.get(action.sessionId);
      if (!session) {
        session = createSessionChatState();
        next.set(action.sessionId, session);
      }

      const timeline = appendAbovePending(
        session.timeline.filter((e) => !(e.kind === 'prompt' && e.prompt.promptId === action.promptId)),
        {
          kind: 'prompt',
          prompt: {
            promptId: action.promptId,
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

    // --- Paged history (perf cycle 2) ------------------------------------
    // Replaces HISTORY_LOADED, which fetched the WHOLE transcript behind a "See
    // previous messages" button and rebuilt it as flat `hist-` bubbles with no
    // tool cards. Pages carry real TranscriptEvents, so a card from history is
    // byte-for-byte a card from the live stream.

    case 'HISTORY_PAGE_REQUESTED': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, { ...session, history: { ...session.history, loading: true } });
      return next;
    }

    case 'HISTORY_PAGE_FAILED': {
      // Keep the cursor: the page is still there, the fetch just failed, and the
      // sentinel will retry when the user scrolls.
      const session = next.get(action.sessionId);
      if (!session) return state;
      next.set(action.sessionId, { ...session, history: { ...session.history, loading: false } });
      return next;
    }

    case 'HISTORY_PAGE_LOADED': {
      // WHY create rather than drop: a resumed session's first page can land
      // BEFORE its SESSION_INIT. App applies SESSION_INIT from the
      // session:created announcement at the next render, while the resume
      // fetches the page at once — and returning `state` here threw the page
      // away with no retry, so resumed sessions opened empty depending on which
      // won (2026-09-24: 2 of 3 in one dev run). A page is only ever requested
      // for a session this window is opening, so its state belongs here;
      // SESSION_INIT is has()-guarded and leaves it intact when it follows.
      let session = next.get(action.sessionId) ?? createSessionChatState();
      const sources = reconcilePageSources(session, action.events);
      session = sources.session;

      // Build this page's own timeline on a SCRATCH state by replaying its
      // events through the very same per-event cases the live path uses, then
      // prepend. Nothing here knows how to render a tool card or a turn — it
      // reuses what already does, which is why a paged card cannot drift from a
      // live one.
      //
      // Ids stay counter-based (nextMessageId/nextTurnId/nextGroupId are module
      // counters that only ever increase), so a prepended page can never collide
      // with what is already on screen even though it is OLDER.
      let scratch: ChatState = new Map();
      // Seed from LIVE seenUuids so overlapping page and live events dedup;
      // otherwise the scratch replay prepends a second copy of a prompt already on screen.
      // ccBackgroundOutcomes: a newer page's "finished" notices must settle
      // the cards this older page launches (see its field comment).
      scratch.set(action.sessionId, {
        ...createSessionChatState(), seenUuids: new Set(session.seenUuids),
        ccBackgroundOutcomes: session.ccBackgroundOutcomes,
      });
      let predecessorUuid: string | undefined;
      let predecessorToolUseId: string | undefined;
      let compactCommand = false;
      for (const ev of sources.events) {
        const compactEcho = ev.type === 'user-message' && !ev.data.parentAgentToolUseId && isCompactCommandEcho(ev.data.text);
        if (ev.type === 'user-message' && !ev.data.parentAgentToolUseId) compactCommand = compactEcho;
        // WHY: an actual command followed by its saved summary proves a CC
        // compaction. A standalone synthetic resume summary proves no new cut.
        for (const pageAction of pageEventToActions(ev, { restoreCompaction: ev.type === 'compact-summary' && compactCommand })) {
          // WHY: seen accounting UUIDs suppress overlapping text in scratch,
          // not a newly discovered boundary anchored to that LIVE source text.
          if (pageAction.type === 'COMPACTION_COMPLETE' && predecessorUuid
            && markerAnchor(session, predecessorUuid, predecessorToolUseId) && !hasMarker(session, pageAction.markerId)) {
            session = reduce(new Map([[action.sessionId, session]]), { ...pageAction, predecessorUuid, predecessorToolUseId }).get(action.sessionId)!;
          }
          // WHY: an EOF page (toEnd, a transfer) overlaps live events; tool cards dedup by toolUseId, which
          // scratch cannot see, so a tool already on screen doubled. Skip ones the live session holds.
          if (pageAction.type === 'TRANSCRIPT_TOOL_USE' && !pageAction.parentAgentToolUseId
            && session.toolCalls.has(pageAction.toolUseId)) continue;
          // WHY: bookkeeping and marker identity are independent. The former
          // still replays; a live turn may already contain this exact boundary.
          if (pageAction.type === 'COMPACTION_COMPLETE' && hasMarker(session, pageAction.markerId)) continue;
          scratch = reduce(scratch, pageAction);
        }
        if (!compactEcho) {
          predecessorUuid = ev.uuid;
          predecessorToolUseId = ev.type === 'tool-use' || ev.type === 'tool-result' ? ev.data.toolUseId : undefined;
        }
        if (ev.type === 'compact-summary') compactCommand = false;
      }
      // Reap on scratch BEFORE merging: live tool ids are not copied from history and must survive.
      const replayed = scratch.get(action.sessionId)!;
      const interrupted = action.reconcileInterrupted ? replayed.activeTurnToolIds : new Set(action.reconcileInterruptedToolIds ?? []);
      const endedSess = interrupted.size
        ? { ...replayed, ...endTurn({ ...replayed, activeTurnToolIds: interrupted }, 'Session was interrupted while this was running') }
        : replayed;
      // Background work launched before this Claude Code process started died
      // with the old process: nothing will report on it, so it reads stopped.
      // Only work with no recorded end — a notice anywhere already read wins.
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
      // A7/C3 (audit): main says no Claude Code process of ours is attached to this
      // transcript (the conversation is only being viewed — a preview, one opened from
      // search, one a closed session left behind). Nothing it launched can still be
      // reporting, so what this page left "running" reads stopped instead of spinning
      // forever. Only THIS page's cards: work the live stream added is untouched, and
      // a session with a live process never sets the flag (its transcript watcher exists).
      const viewOnly = action.reconcileBackground
        ? {
          ...pageSess,
          toolCalls: stopRunningBackground(pageSess.toolCalls, () => true),
          backgroundCommands: stopRunningCommands(pageSess.backgroundCommands, () => true),
        }
        : pageSess;
      next.set(action.sessionId, {
        ...session,
        timeline: [...viewOnly.timeline.filter((e) => !(e.kind === 'system-marker' && hasMarker(session, e.marker.id))), ...session.timeline], // WHY the filter: dividers have no uuid, so seenUuids let the scratch replay draw a second copy of one the live replay drew (cleared chat reopened: each twice)
        // Union the maps page-first so a live entry always wins over a replayed
        // one for the same key (it is the fresher of the two).
        toolCalls: new Map([...viewOnly.toolCalls, ...session.toolCalls]),
        toolGroups: new Map([...viewOnly.toolGroups, ...session.toolGroups]),
        assistantTurns: new Map([...viewOnly.assistantTurns, ...session.assistantTurns]),
        seenUuids: new Set([...session.seenUuids, ...viewOnly.seenUuids]),
        ccBackgroundOutcomes: { ...viewOnly.ccBackgroundOutcomes, ...session.ccBackgroundOutcomes },
        // A page's delivery notices (deck cc-workflows-messaging A-8); a live one wins for the same message.
        ...(viewOnly.peerDeliveries ? { peerDeliveries: { ...viewOnly.peerDeliveries, ...session.peerDeliveries } } : {}),
        // Older page first, so the list reads oldest launch first; a live entry wins for the same id.
        backgroundCommands: { ...viewOnly.backgroundCommands, ...session.backgroundCommands },
        // Fold in what this page counted. session-totals' contract was "rebuilt
        // for free when a resumed session replays its record", which paging
        // broke — the scratch replay accumulates the page's usage and it would
        // otherwise be thrown away, so a resumed session showed no totals at all.
        totals: mergeTotals(session.totals, viewOnly.totals),
        // NAMED deliberately, not left to the `...session` spread: pages are
        // PREPENDED, so an OLDER page can carry a compaction whose re-based
        // occupancy predates the live one. The live value always wins. Adding
        // `viewOnly.contextUsedOverride` here would read as a consistency fix and
        // would silently roll the context gauge backwards.
        contextUsedOverride: session.contextUsedOverride,
        // WHY (2026-12-21): a saved provider error. When this is the FIRST page of a
        // reopened chat (nothing on screen yet, no live error, no running turn) and the
        // scratch replay ended still in 'error' (no later event cleared it, as live
        // would), carry the red note over so the chat is not left looking cut off.
        // An older page (scroll-up) never qualifies: the session already holds newer
        // state, and `...session` above keeps it.
        ...(viewOnly.attentionState === 'error' && session.timeline.length === 0
          && session.attentionState === 'ok' && !session.isThinking
          ? { attentionState: 'error' as const, errorMessage: viewOnly.errorMessage,
              errorCode: viewOnly.errorCode, errorKind: viewOnly.errorKind }
          : {}),
        history: { cursor: action.cursor, hasMore: action.hasMore, loading: false },
      });
      return next;
    }

    // /cost and /usage — appends a point-in-time stats snapshot card to the timeline.
    // Permanent (not dismissible); reducer is write-only, UsageCard reads from snapshot.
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

    // /compact — inserts spinner card + sets pending flag. Claude Code does the
    // actual summarization via API; we detect completion via transcript shrink
    // OR next turn-complete (see COMPACTION_COMPLETE). Keep existing timeline —
    // the user should still see their messages during the 10-30s compaction.
    case 'COMPACTION_PENDING': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY: replaying a start must not move the spinner or restart its clock.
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

    // Compaction finished — remove the spinner, insert a marker, but KEEP
    // the pre-compaction timeline so the user can scroll back and read what
    // they discussed. Claude's actual context is now just the summary (which
    // arrives as a new assistant-turn via transcript events), but visually
    // showing the history matches how long chat threads feel elsewhere.
    // ChatView fades entries above the marker to hint they're "archived".
    // Invoked when the compact summary arrives, or on the first turn-complete after
    // pending (resume-from-summary).
    case 'COMPACTION_COMPLETE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY the second half: "Resume from summary" raises this screen's own spinner with no host operation behind it. A boundary
      // Claude Code wrote after the spinner began is that compaction's end; without this the divider would sit beside a spinner
      // that three minutes later claims it failed. A host-owned spinner still ends only by its own operation.
      const matchesPending = matchingCompaction(session, action.operationId, action.recorded === true)
        || (action.ccTrigger === 'manual' && action.operationId === undefined && !!session.compactionPending
          && !session.compactionPending.hostOwned && (action.timestamp ?? 0) + CLOCK_SLACK_MS >= session.compactionPending.startedAt);
      // WHY: a terminal failure belongs only to its operation; recorded success
      // is durable and may restore a boundary without owning this screen's spinner.
      if (action.aborted ? !matchesPending : !session.compactionPending && !action.auto && !action.recorded) return state;
      const timeline = matchesPending ? session.timeline.filter(entry => entry.kind !== 'compacting'
        || (!!session.compactionPending?.id && entry.id !== session.compactionPending.id)) : session.timeline;
      const pending = matchesPending ? null : session.compactionPending;
      if (hasMarker(session, action.markerId)) {
        if (!matchesPending) return state;
        next.set(action.sessionId, { ...session, timeline, compactionPending: pending });
        return next;
      }
      // The harness's own figure wins where it exists: it is the only source a
      // NATIVE session has, and it measures the same window the chip does. The
      // compactionPending fallback is Claude Code's statusline reading, captured
      // when the user typed /compact.
      const before = action.beforeContextTokens ?? (matchesPending ? session.compactionPending?.beforeContextTokens : null) ?? null;
      const after = action.afterContextTokens;
      let label: string;
      if (action.aborted) {
        label = 'Compaction may have failed';
      } else if (before != null && after != null && before > after) {
        const freed = before - after;
        label = `${action.ccTrigger === 'auto' ? 'Compacted automatically' : 'Compacted'} · freed ${freed.toLocaleString()} tokens`;
      } else {
        label = action.ccTrigger === 'auto' ? 'Compacted automatically' : 'Conversation compacted';
      }
      const marker: SystemMarker = {
        id: action.markerId, timestamp: action.timestamp ?? Date.now(), label,
        // WHY: a failed attempt did not summarize or remove any model context.
        variant: action.aborted ? 'info' : 'compact',
        ...(action.summary ? { summary: action.summary } : {}),
        ...(action.retainedFromUuid !== undefined ? { retainedFromUuid: action.retainedFromUuid } : {}),
      };
      // WHY: summarization is not turn completion. Keeping the logical turn
      // protects tools, retries and usage; presentation splits at this segment.
      next.set(action.sessionId, { ...session,
        ...appendSystemMarker({ ...session, timeline }, marker, action.recorded,
          action.predecessorUuid ? markerAnchor(session, action.predecessorUuid, action.predecessorToolUseId) : undefined), compactionPending: pending });
      return next;
    }

    // A native /compact or /clear landed: re-base the context gauge and count
    // what the summarize request itself cost. Both facts come off the same
    // transcript event; neither has anywhere else to arrive from, because no turn
    // completes for either action.
    case 'NATIVE_HISTORY_REWRITTEN': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // addTurnUsage is not idempotent, so a re-delivered event must not bill the
      // summary twice. The override is idempotent (the same number either way)
      // and is applied regardless.
      const alreadyCounted = session.seenUuids.has(action.uuid);
      const totals = alreadyCounted || !action.usage
        ? session.totals
        : addTurnUsage(session.totals, action.usage);
      // A re-delivered rewrite must not roll the gauge back either: by the time
      // it arrives again a later turn may have measured the window for real, and
      // TRANSCRIPT_TURN_COMPLETE cleared this override on purpose. The uuid is
      // recorded for EVERY rewrite, not only billing ones, so /clear gets the
      // same protection as /compact.
      const override = alreadyCounted ? session.contextUsedOverride : action.contextUsedTokens;
      // Nothing to change → return the ORIGINAL state so the useSyncExternalStore
      // snapshot keeps its object identity (session-totals.ts's contract).
      if (totals === session.totals && alreadyCounted) return state;
      next.set(action.sessionId, {
        ...session,
        totals,
        seenUuids: alreadyCounted ? session.seenUuids : markSeen(session, action.uuid),
        contextUsedOverride: override,
      });
      return next;
    }

    // "Couldn't compact / clear" card (waiting-notice T4): on screen only, one per command, above any pending bubble.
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

    // /copy picker — inserts a copy-picker card inline. Removed on click or cancel.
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

    // /clear — wipes visible timeline, inserts a thin divider, resets turn state.
    // Claude Code's own context is reset separately by forwarding /clear to the PTY.
    // We preserve toolCalls/toolGroups Maps so any mid-flight results that arrive
    // after the clear (before the PTY-level reset takes effect) don't crash lookups.
    case 'CLEAR_TIMELINE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // The same divider delivered twice (a replay of the host's numbered event) is drawn once (one-core R5-4a).
      const id = action.markerId;
      if (id !== undefined && hasMarker(session, id)) return state;
      next.set(action.sessionId, {
        ...session,
        ...endTurn(session),
        // APPEND the boundary — do not replace the timeline. Clearing resets the
        // MODEL'S context, not the user's ability to read what they said
        // (Destin, 2026-07-28: "/clear ... seems to completely wipe the visible
        // timeline ... we should ensure it works like /compact and leaves the
        // messages visible but faded"). /compact already had the right shape:
        // keep everything, mark the boundary, fade what is no longer in context.
        // ChatView renders entries above a 'clear' marker exactly as it renders
        // entries above a 'compact' one.
        //
        // This also de-fangs the reason CLEAR_TIMELINE was called irreversible:
        // nothing is destroyed, so a clear the runtime later refuses costs a
        // stray marker rather than a conversation.
        // WHY no marker without an id (sync-fix6): a live native `context-clear` only resets the turn here; the record's `clear` line draws the divider.
        // WHY the filter: this line is the answer a clear with a lost connection was waiting for. A line the screen already had is not
        // (a reconnect may start the chat over and play it again).
        timeline: id === undefined ? session.timeline : appendAbovePending(
          session.timeline.filter((e) => e.kind !== 'control-failure' || e.why !== 'unanswered' || e.clearsBefore?.includes(id)),
          { kind: 'system-marker', marker: { id, timestamp: action.timestamp, label: 'Conversation cleared', variant: 'clear' } }),
      });
      return next;
    }

    // Same divider shape as CLEAR_TIMELINE, for a recorded model switch (the
    // `model-switch` transcript event, both runtimes). Never touches isThinking:
    // a switch produces no turn to end one with.
    case 'MODEL_SWITCH_MARKER': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      if (hasMarker(session, action.markerId)) return state; // see CLEAR_TIMELINE
      const marker = { id: action.markerId, timestamp: action.timestamp, label: action.label, variant: 'model' as const };
      const timeline = replaceTrailingModelMarker(session, marker);
      next.set(action.sessionId, timeline ? { ...session, timeline } : { ...session, ...appendSystemMarker(session, marker) });
      return next;
    }

    default:
      return undefined;
  }
}
