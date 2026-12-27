import { ChatAction, ChatState, SessionChatState, TimelineEntry, abnormalStopReason } from '../chat-types';
import { ToolCallState } from '../../../shared/types';
import { appendAbovePending } from '../timeline-boundaries';
import { boundPendingIndex, recordedUserMessage } from '../queue-bubbles';
import { isPlaceholderModelId } from '../../../shared/model-ids';
import { addTurnUsage, addSubagentUsage } from '../session-totals';
import { nativeCommandFromRun, putCommand } from '../background-commands';
import { interruptedAssistantTurns } from '../interrupted-turn';
import {
  nextMessageId,
  isCompactCommandEcho,
  isBlankDelta,
  markSeen,
  getOrCreateTurn,
  endTurn,
  applySubagentEvent,
  findSpecialistCard,
} from './shared';

// Reducer cases for transcript lines that write a turn: messages, replies, and how a turn ends.

/** A message's text minus every space, tab and line break (see sameUserMessage). */
function visibleText(s: string): string {
  return s.replace(/\s+/g, '');
}

/** Whether a recorded user line is the message a pending bubble drew. Attachment paths and
 *  Claude Code's `[Image #N]` placeholders are set aside, or the bubble never confirms. */
export function sameUserMessage(message: { content: string; attachments?: string[] }, recorded: string): boolean {
  if (message.content === recorded) return true;
  // Spacing is ignored: Claude Code can record it changed (see docs/chat-reducer.md).
  if (visibleText(message.content) === visibleText(recorded)) return true;
  const paths = message.attachments;
  if (!paths?.length) return false;
  const words = (s: string) => {
    let out = s;
    for (const p of paths) out = out.split(p).join(' ');
    return visibleText(out.replace(/\[Image #\d+\]/g, ' '));
  };
  return words(message.content) === words(recorded);
}

/** Whether a native delta would merge into the open segment; creates no turn, so the caller
 *  can drop a blank chunk that would stand alone. */
function mergesIntoOpenSegment(
  session: SessionChatState,
  type: 'text' | 'reasoning',
  partId: string | undefined,
): boolean {
  if (!partId || !session.currentTurnId) return false;
  const turn = session.assistantTurns.get(session.currentTurnId);
  const last = turn?.segments[turn.segments.length - 1];
  return !!last && last.type === type && last.partId === partId;
}

/** A Bash card that announced a shell id but has no live run record after replay was running
 *  when the app quit. Null when nothing changes. */
export function markOrphanedShellRuns(toolCalls: Map<string, ToolCallState>, parked?: Map<string, unknown>): Map<string, ToolCallState> | null {
  let out: Map<string, ToolCallState> | null = null;
  for (const [id, card] of toolCalls) {
    // A parked record from the host is the truth, not "stopped when the app quit".
    if (card.toolName !== 'Bash' || card.shellRun || !card.response || parked?.has(id)) continue;
    const m = /\(shell id (sh-[0-9a-f]+)\)/.exec(card.response);
    if (!m) continue;
    out ??= new Map(toolCalls);
    out.set(id, {
      ...card,
      shellRun: {
        toolUseId: card.toolUseId, shellId: m[1], status: 'stopped', stopReason: 'app-quit',
        detached: /^Still running after/.test(card.response),
        // Empty means unknown: the card hides the timer and log line.
        startedAt: 0, tail: '', logPath: '',
      },
    });
  }
  return out;
}

export function turnCases(state: ChatState, action: ChatAction, next: ChatState): ChatState | undefined {
  switch (action.type) {
    case 'TRANSCRIPT_THINKING_HEARTBEAT': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // The attach snapshot may predate a newer live push. Its uuid dedup is apart from
      // seenUuids, so a plain heartbeat keeps usage.
      if (action.usageProgress && action.uuid && action.uuid === session.usageProgressUuid) return state;
      const newerProgress = !!action.usageProgress && action.timestamp !== undefined
        && action.timestamp > session.usageProgressAt;
      if (action.usageProgress && !newerProgress) return state;
      // stalled = red, parked turn; stallWarning = amber 'stuck' (may be hanging); a plain
      // heartbeat clears both.
      const attentionState = action.stalled ? 'stalled'
        : action.stallWarning ? 'stuck'
        : 'ok';
      next.set(action.sessionId, {
        ...session,
        // A heartbeat also fences an older progress-only attach, whose 'ok' would dismiss a warning.
        ...(action.timestamp !== undefined && action.timestamp > session.usageProgressAt
          ? { usageProgressAt: action.timestamp } : {}),
        ...(newerProgress ? {
          inProgressUsage: action.usageProgress!,
          usageProgressUuid: action.uuid ?? null,
          // A measured window supersedes the /compact or /clear re-based gauge.
          ...(action.usageProgress!.contextUsedTokens != null ? { contextUsedOverride: null } : {}),
        } : {}),
        lastActivityAt: Date.now(),
        attentionState,
        ...(action.turnStarted ? { isThinking: true, errorMessage: null, errorCode: null, errorKind: null } : {}),
        stallWarning: action.stallWarning ?? null,
        // Counted from the last output, and stamped once so a repeat heartbeat doesn't restart it. Kept only
        // while already 'stalled': many cases set 'ok' without clearing it.
        stalledSince: action.stalled
          ? ((session.attentionState === 'stalled' ? session.stalledSince : null) ?? Date.now() - (action.silentMs ?? 0))
          : null,
        // Cleared by the next plain heartbeat. A stall carries none of its own and means
        // "still waiting", so keep the current reading then.
        promptProcessing: action.promptProcessing
          ?? ((action.stallWarning || action.stalled) ? session.promptProcessing : null),
      });
      return next;
    }

    // Manual stall Retry: erase the abandoned attempt first, or the re-run's deltas merge
    // into it and the half sentence shows twice.
    case 'NATIVE_PARTS_DROPPED': {
      const session = next.get(action.sessionId);
      if (!session || !session.currentTurnId) return state;
      const turn = session.assistantTurns.get(session.currentTurnId);
      if (!turn) return state;
      const drop = new Set(action.partIds);
      // Part ids repeat across steps (the AI SDK falls back to 'text-0'), so drop only the
      // TRAILING run of matching segments; a tool-group or plan segment ends the run.
      let cut = turn.segments.length;
      while (cut > 0) {
        const seg = turn.segments[cut - 1];
        const matches = (seg.type === 'text' || seg.type === 'reasoning')
          && !!seg.partId && drop.has(seg.partId);
        if (!matches) break;
        cut--;
      }
      const segments = turn.segments.slice(0, cut);
      if (segments.length === turn.segments.length) return state;
      const assistantTurns = new Map(session.assistantTurns);
      assistantTurns.set(session.currentTurnId, { ...turn, segments });
      next.set(action.sessionId, { ...session, assistantTurns });
      return next;
    }

    case 'TRANSCRIPT_USER_MESSAGE': {
      // Subagent briefing: already shown in the parent Agent card.
      if (action.parentAgentToolUseId) return state;
      let session = next.get(action.sessionId);
      if (!session) return state;

      // A reload replays from disk while live events arrive; drop applied uuids.
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      if (!action.slashCommand) session = { ...session, transcriptTurnUuid: action.uuid };
      // An unstamped local end closes the lane; only a recorded user turn reopens it, on
      // the host's clock.
      if (session.usageProgressAt === Infinity) {
        session = { ...session, usageProgressAt: action.timestamp };
      }
      const seenUuids = action.uuid
        ? markSeen(session, action.uuid)
        : session.seenUuids;

      // Legacy native queue rows (no epoch) leave here by oldest content match.
      let queuedMessages = session.queuedMessages;
      // Rows with an epoch are host identities that only QUEUE_SYNCED retires: a fresh "hi"
      // must not hide a paused "hi".
      // (a line that names its send takes only that send's row)
      const queuedIdx = queuedMessages.findIndex((q) => !q.sendEpoch && (action.sendId ? q.queueId === `agy-${action.sendId}` : q.content === action.text));
      if (queuedIdx !== -1) {
        queuedMessages = [
          ...queuedMessages.slice(0, queuedIdx),
          ...queuedMessages.slice(queuedIdx + 1),
        ];
      }

      // Confirm the OLDEST matching pending bubble, so identical ones confirm in order.
      let confirmedIdx = -1;
      // Captured while narrowed: an early return after markSeen would record the uuid without
      // applying the message.
      let confirmedEntry: Extract<TimelineEntry, { kind: 'user' }> | null = null;
      // Queue sends are confirmed by identity: Claude Code records the queue's wording.
      confirmedIdx = boundPendingIndex(session.timeline, action.uuid);
      if (confirmedIdx >= 0) confirmedEntry = session.timeline[confirmedIdx] as Extract<TimelineEntry, { kind: 'user' }>;
      // A line that names its send is that bubble's and no other's.
      if (action.sendId && confirmedIdx < 0) {
        confirmedIdx = session.timeline.findIndex((e) => e.kind === 'user' && e.pending === true && e.sendId === action.sendId);
        if (confirmedIdx >= 0) confirmedEntry = session.timeline[confirmedIdx] as Extract<TimelineEntry, { kind: 'user' }>;
      }
      // Waiting bubbles first, given-up ones after, or a retyped "yes" confirms the lost one.
      for (let k = 0, n = session.timeline.length; confirmedIdx < 0 && k < 2 * n; k++) {
        const i = k % n, entry = session.timeline[i];
        if (
          entry.kind === 'user' &&
          entry.pending === true && (k < n) !== !!entry.sendStale &&
          // A refused native draft was never accepted, so older identical history can't
          // confirm it; other send notes may still be corrected by a real echo.
          !entry.sendRefused &&
          // words only for a line that names no send (Claude Code, and a computer on an older release)
          !action.sendId &&
          sameUserMessage(entry.message, action.text)
        ) {
          confirmedIdx = i;
          confirmedEntry = entry;
          break;
        }
      }

      if (confirmedIdx >= 0 && confirmedEntry) {
        const entry = confirmedEntry;
        // Rebuilt, not spread, so no stale field carries over.
        const confirmed: TimelineEntry = {
          kind: 'user',
          message: entry.message,
          pending: false,
          uuid: action.uuid,
          ...(action.sendId ? { sendId: action.sendId } : {}),
        };
        // Placed where the transcript recorded it (see appendAbovePending).
        const timeline = appendAbovePending(
          [...session.timeline.slice(0, confirmedIdx), ...session.timeline.slice(confirmedIdx + 1)],
          confirmed,
        );
        next.set(action.sessionId, {
          ...session,
          timeline,
          seenUuids,
          queuedMessages,
          // see below
          ...(action.slashCommand ? {} : {
            isThinking: true,
            currentGroupId: null,
            currentTurnId: null,
            attentionState: 'ok' as const,
          }),
        });
        return next;
      }

      // A finished background command's notice folds into its Bash card (the turn boundary
      // stays, no bubble). A live record with the real tail is never overwritten.
      if (action.injected === 'shell-complete' && action.injectedMeta?.kind === 'shell') {
        const toolCalls = new Map(session.toolCalls);
        let folded = false;
        for (const r of action.injectedMeta.runs) {
          const card = toolCalls.get(r.toolUseId);
          if (!card) continue;
          folded = true;
          if (card.shellRun && card.shellRun.status !== 'running') continue;
          const startedAt = card.shellRun?.startedAt ?? action.timestamp - r.elapsedMs;
          toolCalls.set(r.toolUseId, {
            ...card,
            shellRun: {
              toolUseId: r.toolUseId, shellId: r.shellId,
              status: r.stopReason ? 'stopped' : 'exited', exitCode: r.exitCode, stopReason: r.stopReason,
              detached: card.shellRun?.detached, startedAt, endedAt: startedAt + r.elapsedMs,
              tail: card.shellRun?.tail ?? '', logPath: r.logPath,
            },
          });
        }
        if (folded) {
          next.set(action.sessionId, {
            ...session, toolCalls, seenUuids, queuedMessages,
            isThinking: true, currentGroupId: null, currentTurnId: null, attentionState: 'ok',
          });
          return next;
        }
      }

      // A background specialist's report folds into the Task card that hired it (turn
      // boundary kept, no bubble); falls through to a standalone card when that card is not
      // here. Only the specialist meta shape (kind undefined) qualifies.
      if (action.injected && action.injectedMeta && action.injectedMeta.kind === undefined) {
        const cardId = findSpecialistCard(session.toolCalls, {
          parentToolCallId: action.injectedMeta.parentToolCallId,
          childId: action.injectedMeta.childId,
        }, { carrierFirst: true });
        if (cardId) {
          const card = session.toolCalls.get(cardId)!;
          const toolCalls = new Map(session.toolCalls);
          toolCalls.set(cardId, {
            ...card,
            specialistReport: {
              text: action.text,
              status: action.injectedMeta.status,
              steps: action.injectedMeta.steps,
              timestamp: action.timestamp,
            },
          });
          next.set(action.sessionId, {
            ...session,
            toolCalls,
            seenUuids,
            queuedMessages,
            isThinking: true,
            currentGroupId: null,
            currentTurnId: null,
            attentionState: 'ok',
          });
          return next;
        }
      }

      // Drop the redundant `/compact` and `/clear` echoes but keep the event's other
      // effects. Below the confirm arm so an optimistic bubble is still confirmed.
      const suppressBubble = isCompactCommandEcho(action.text)
        || (action.slashCommand === true && /^\/clear(\s|$)/.test(action.text.trim()));

      const sendsInFlight = action.sendId ? undefined : session.sendsInFlight?.map((f) => ({ ...f, landed: [...f.landed.slice(-9), action.text] }));
      // No pending match (a drained queue message, a remote client, terminal typing).
      const message = recordedUserMessage(nextMessageId(), action);

      next.set(action.sessionId, {
        ...session,
        // A host-injected turn has no optimistic bubble, so `injected` only lands here.
        timeline: suppressBubble ? session.timeline : appendAbovePending(session.timeline, {
          kind: 'user', message, pending: false, uuid: action.uuid, ...(action.sendId ? { sendId: action.sendId } : {}),
          ...(action.injected ? { injected: action.injected } : {}),
          ...(action.injectedMeta ? { injectedMeta: action.injectedMeta } : {}),
        }),
        ...(sendsInFlight ? { sendsInFlight } : {}),
        seenUuids,
        queuedMessages,
        // A slash command starts no turn: many get no reply.
        ...(action.slashCommand ? {} : {
          isThinking: true,
          currentGroupId: null,
          currentTurnId: null,
          // Transcript activity: stale banners go.
          attentionState: 'ok' as const,
        }),
      });
      return next;
    }

    case 'TRANSCRIPT_ASSISTANT_TEXT': {
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Replay/live dedup: native deltas each have their own uuid, so this never drops one.
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      const seenUuids = action.uuid
        ? markSeen(session, action.uuid)
        : session.seenUuids;

      // Some models stream newline-only chunks around tool calls, each opening an empty
      // bubble. Drop blank text that cannot join an open paragraph, here where every
      // renderer reads. Activity, not output. Pinned by tests/bubble-grouping-scenarios.test.tsx.
      if (isBlankDelta(action.text) && !mergesIntoOpenSegment(session, 'text', action.partId)) {
        next.set(action.sessionId, { ...session, seenUuids, lastActivityAt: Date.now() });
        return next;
      }

      const { assistantTurns, timeline, currentTurnId } = getOrCreateTurn(session, action.timestamp);
      const turn = assistantTurns.get(currentTurnId)!;
      // Same partId merges into the last text segment; without one (Claude Code) append.
      let segments = turn.segments;
      const lastIdx = segments.length - 1;
      const last = lastIdx >= 0 ? segments[lastIdx] : null;
      if (action.partId && last && last.type === 'text' && last.partId === action.partId) {
        segments = [...segments.slice(0, lastIdx), { ...last, content: last.content + action.text,
          lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp }];
      } else {
        segments = [...segments, { type: 'text', content: action.text, messageId: nextMessageId(), partId: action.partId,
          sourceUuid: action.uuid, sourceTimestamp: action.timestamp, lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp, ...(action.apiError ? { apiError: action.apiError } : {}) }];
      }
      // `?? turn.model` never clobbers a captured model with null.
      assistantTurns.set(currentTurnId, {
        ...turn,
        segments,
        model: action.model ?? turn.model,
      });

      next.set(action.sessionId, {
        ...session, assistantTurns, timeline, currentTurnId, seenUuids,
        currentGroupId: null,
        lastActivityAt: Date.now(),
        // A later turn's model replaces the host's announcement; the turn already running when it
        // came keeps the old model and must not undo it.
        ...(session.modelAnnounced && action.model && !isPlaceholderModelId(action.model) && currentTurnId !== session.modelAnnounced.turnId
          ? { modelAnnounced: null } : {}),
        // Visible output: the thinking indicator hides while this is fresh.
        lastOutputAt: Date.now(),
        attentionState: 'ok',
        stallWarning: null,
        stalledSince: null,
        // Prefill is over, or the readout resurfaces in a later generation pause.
        promptProcessing: null,
      });
      return next;
    }

    // Reasoning arrives as per-token deltas merged by partId.
    case 'TRANSCRIPT_ASSISTANT_REASONING': {
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;
      // Reasoning overlaps pages and live feeds like text.
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      const seenUuids = action.uuid ? markSeen(session, action.uuid) : session.seenUuids;

      // A blank chunk that can't join would show an empty "Show reasoning" toggle.
      if (isBlankDelta(action.text) && !mergesIntoOpenSegment(session, 'reasoning', action.partId)) {
        next.set(action.sessionId, { ...session, seenUuids, lastActivityAt: Date.now() });
        return next;
      }

      const { assistantTurns, timeline, currentTurnId } = getOrCreateTurn(session);
      const turn = assistantTurns.get(currentTurnId)!;
      let segments = turn.segments;
      const lastIdx = segments.length - 1;
      const last = lastIdx >= 0 ? segments[lastIdx] : null;
      if (
        action.partId
        && last
        && last.type === 'reasoning'
        && last.partId === action.partId
      ) {
        const merged = { ...last, content: last.content + action.text,
          lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp };
        segments = [...segments.slice(0, lastIdx), merged];
      } else {
        segments = [
          ...segments,
          { type: 'reasoning', content: action.text, messageId: nextMessageId(), partId: action.partId,
            sourceUuid: action.uuid, sourceTimestamp: action.timestamp, lastSourceUuid: action.uuid, lastSourceTimestamp: action.timestamp },
        ];
      }
      assistantTurns.set(currentTurnId, { ...turn, segments });

      next.set(action.sessionId, {
        ...session, assistantTurns, timeline, currentTurnId, seenUuids,
        currentGroupId: null,
        lastActivityAt: Date.now(),
        // Visible output, as for text.
        lastOutputAt: Date.now(),
        attentionState: 'ok',
        stallWarning: null,
        stalledSince: null,
        promptProcessing: null,
      });
      return next;
    }

    case 'TRANSCRIPT_TURN_COMPLETE': {
      // A sub-agent's end_turn must not touch the parent's model or end its turn.
      if (action.parentAgentToolUseId) return state;
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Completion metadata goes on the turn before endTurn(); with no turn yet, an abnormal
      // stopReason mints one below, stamped by the same path.
      const abnormalStop = abnormalStopReason(action.stopReason);
      let assistantTurns = new Map(session.assistantTurns);
      let timeline = session.timeline;
      let seenUuids = session.seenUuids;
      let targetTurnId = session.currentTurnId;
      let mintedTimestamp: number | null = null;
      if (!targetTurnId && abnormalStop && !session.seenUuids.has(action.uuid)) {
        // A turn with only contentless steps has nowhere to show an abnormal stopReason, so
        // mint an empty one. The uuid guard stops each replay adding a ghost turn.
        const created = getOrCreateTurn(session);
        assistantTurns = created.assistantTurns;
        timeline = created.timeline;
        targetTurnId = created.currentTurnId;
        // The event's own time, not the re-dock time.
        mintedTimestamp = action.timestamp;
      }
      // turn-complete is re-delivered on replay and addTurnUsage is not idempotent. It can
      // share its uuid with the reply's text event, so counting has its own key.
      const usageKey = `usage:${action.uuid}`;
      const alreadyCounted = session.seenUuids.has(usageKey);
      if (!alreadyCounted) {
        markSeen(session, action.uuid);
        seenUuids = markSeen(session, usageKey);
      }
      if (targetTurnId) {
        const turn = assistantTurns.get(targetTurnId);
        if (turn) {
          assistantTurns.set(targetTurnId, {
            ...turn,
            stopReason: action.stopReason,
            // Keep a model already captured from assistant-text.
            model: action.model ?? turn.model,
            anthropicRequestId: action.anthropicRequestId,
            sourceCompletionUuid: action.uuid,
            usage: action.usage,
            ...(mintedTimestamp !== null ? { timestamp: mintedTimestamp } : {}),
          });
        }
      }

      // Subagent turn-completes returned above; a specialist's spend arrives once as
      // TRANSCRIPT_SUBAGENT_USAGE.
      const totals = alreadyCounted ? session.totals : addTurnUsage(session.totals, action.usage ?? {});

      // A measured count beats the /compact or /clear re-based figure.
      next.set(action.sessionId, { ...session, timeline, seenUuids, totals, contextUsedOverride: null, ...endTurn(session, undefined, assistantTurns, action.timestamp) });
      return next;
    }

    // One specialist's total spend, added to the parent's totals. Bookkeeping only: no
    // timeline or turn state, so finishing between turns can't end one.
    case 'TRANSCRIPT_SUBAGENT_USAGE': {
      const session = state.get(action.sessionId);
      // Never mint a session for a report this window doesn't hold.
      if (!session) {
        // Should be impossible; warn, since the cost would otherwise be silently uncounted.
        // (A repeat delivery below is expected and stays quiet.)
        console.warn(`[chat] subagent-usage arrived for session ${action.sessionId}, which this window does not hold — that specialist's tokens and cost are counted nowhere`);
        return state;
      }
      // No usage: a malformed or legacy event with nothing to count.
      if (!action.usage) return state;
      // A resume replays the record while live events may still arrive.
      if (session.seenUuids.has(action.uuid)) return state;
      next.set(action.sessionId, {
        ...session,
        totals: addSubagentUsage(session.totals, action.usage),
        seenUuids: markSeen(session, action.uuid),
      });
      return next;
    }

    case 'DIRECT_STOP_CONFIRMED':
    case 'TRANSCRIPT_INTERRUPT': {
      const session = next.get(action.sessionId);
      if (!session || session.seenUuids.has(action.uuid)) return state;
      // Receipts and batched/fill events can arrive after a newer user turn.
      if (action.type === 'DIRECT_STOP_CONFIRMED' && (!session.isThinking || session.transcriptTurnUuid !== action.userUuid)) return state;

      // Interrupted: like TURN_COMPLETE with stopReason 'interrupted'; in-flight tools fail
      // with 'Turn interrupted'.
      const assistantTurns = interruptedAssistantTurns(session);

      // Tokens already spent go to totals only: stamped on the turn, with no
      // contextUsedTokens, the gauge would sum every step's prompt.
      const totals = action.usage && !session.seenUuids.has(action.uuid)
        ? addTurnUsage(session.totals, action.usage)
        : session.totals;
      next.set(action.sessionId, {
        ...session,
        totals,
        // Consumed even with no usage.
        seenUuids: markSeen(session, action.uuid),
        ...endTurn(session, 'Turn interrupted', assistantTurns, action.timestamp),
      });
      return next;
    }

    case 'TRANSCRIPT_REPLAY_COMPLETE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // A re-dock replays history while a tool is really running; only main can tell, for
      // native sessions. Orphan marking applies either way: it only touches cards with no
      // live record.
      const orphaned = markOrphanedShellRuns(session.toolCalls, session.parkedShellRuns);
      let orphanCommands = session.backgroundCommands;
      if (orphaned) {
        for (const [cardId, card] of orphaned) {
          if (card.shellRun && !session.toolCalls.get(cardId)?.shellRun) orphanCommands = putCommand(orphanCommands, nativeCommandFromRun(card.shellRun, card));
        }
      }
      const withShells = orphaned ? { ...session, toolCalls: orphaned, backgroundCommands: orphanCommands } : session;
      if (!action.sessionIdle) {
        if (!orphaned) return state;
        next.set(action.sessionId, withShells);
        return next;
      }
      // endTurn fails orphaned cards and clears in-flight state. The message doesn't claim
      // completion, which is unknown. endTurn also resets attentionState and errorMessage, so
      // they are re-asserted: a `session:open` fill replays a live error before this marker.
      const ended = endTurn(withShells, 'Session was closed while this was running');
      next.set(action.sessionId, {
        ...withShells,
        ...ended,
        ...(session.attentionState === 'error'
          ? { attentionState: 'error' as const, errorMessage: session.errorMessage, errorCode: session.errorCode, errorKind: session.errorKind }
          : {}),
      });
      return next;
    }

    default:
      return undefined;
  }
}
