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

/**
 * Whether a transcript user line is the message a pending bubble drew: the exact text, or, for a
 * message sent with attachments, the same words once the bubble's attachment paths and Claude
 * Code's `[Image #N]` placeholders are set aside. WHY (2026-09-11 order investigation): the bubble
 * reads "<path> what is this" while Claude Code records "[Image #1] what is this", so it never
 * confirmed and stayed pinned at the bottom beside the recorded copy.
 */
function sameUserMessage(message: { content: string; attachments?: string[] }, recorded: string): boolean {
  if (message.content === recorded) return true;
  // WHY spacing is ignored (2026-09-23): CC can record a message with its spacing changed (a
  // pasted tab swallowed as the Tab key), and an exact-only match drew the recorded copy at the
  // top while the bubble stayed pinned below every reply. See docs/chat-reducer.md.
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

/**
 * True when a native delta with this partId would MERGE into the open turn's
 * last segment (same type, same partId) rather than open a new segment. Reads
 * the session without creating a turn — the caller uses it to decide whether a
 * blank chunk has a paragraph to join (keep) or would stand alone (drop).
 */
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

/**
 * Specialists 1c: which Task card owns a child. Prefer the explicit
 * parentToolCallId (the ledger and the ask router both carry it); fall back to
 * the card whose run/agentId names the child — covers a routed ask that
 * arrived without the id (older host) after the run record already landed.
 */
/** G-1 resume rule (spec §5.7): a Bash card whose result announced a shell id
 *  but that carries no live run record after replay was running when the app
 *  quit (a live registry would have replayed its record before this point).
 *  Returns null when no card changes so the reducer can keep its Map ref. */
export function markOrphanedShellRuns(toolCalls: Map<string, ToolCallState>, parked?: Map<string, unknown>): Map<string, ToolCallState> | null {
  let out: Map<string, ToolCallState> | null = null;
  for (const [id, card] of toolCalls) {
    // A record the host refilled (session:open) is parked until its card appears: it is the truth, not "stopped when the app quit".
    if (card.toolName !== 'Bash' || card.shellRun || !card.response || parked?.has(id)) continue;
    const m = /\(shell id (sh-[0-9a-f]+)\)/.exec(card.response);
    if (!m) continue;
    out ??= new Map(toolCalls);
    out.set(id, {
      ...card,
      shellRun: {
        toolUseId: card.toolUseId, shellId: m[1], status: 'stopped', stopReason: 'app-quit',
        detached: /^Still running after/.test(card.response),
        // Unknown after a restart: the card hides the timer and the log line
        // when these are empty rather than inventing "0s" or a blank path.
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
      // WHY: the attach snapshot is sent after history, but may have been
      // captured before a newer live push. UUID dedup is separate from the
      // durable seenUuids set, and an ordinary heartbeat must preserve usage.
      if (action.usageProgress && action.uuid && action.uuid === session.usageProgressUuid) return state;
      const newerProgress = !!action.usageProgress && action.timestamp !== undefined
        && action.timestamp > session.usageProgressAt;
      if (action.usageProgress && !newerProgress) return state;
      // Three heartbeat shapes, in descending severity:
      //   stalled     → the turn is parked. RED dot, card on screen.
      //   stallWarning→ stage 1, "may be wrong, I don't know". AMBER dot.
      //   plain       → activity resumed. Clears both.
      //
      // Fix (2026-08-16): the warning branch used to set 'ok', so the dot stayed
      // GREEN for the whole countdown — the app asserting health while telling
      // the user it may be hanging. 'stuck' is the state that means exactly
      // "something may be wrong and I don't know", which is what a warning is.
      const attentionState = action.stalled ? 'stalled'
        : action.stallWarning ? 'stuck'
        : 'ok';
      next.set(action.sessionId, {
        ...session,
        // A stall (or plain host heartbeat) also fences an older progress-only
        // attach; otherwise its implicit 'ok' would dismiss the newer warning.
        ...(action.timestamp !== undefined && action.timestamp > session.usageProgressAt
          ? { usageProgressAt: action.timestamp } : {}),
        ...(newerProgress ? {
          inProgressUsage: action.usageProgress!,
          usageProgressUuid: action.uuid ?? null,
          // A measured window from the new request supersedes the re-based
          // /compact or /clear gauge. Cumulative-only progress does not.
          ...(action.usageProgress!.contextUsedTokens != null ? { contextUsedOverride: null } : {}),
        } : {}),
        lastActivityAt: Date.now(),
        attentionState,
        stallWarning: action.stallWarning ?? null,
        // Stamped once and held: a repeat heartbeat must not restart the
        // count-up, so an already-parked session keeps its original stamp.
        //
        // Fix (M8, whole-branch review 2026-08-16): the held-stamp rule used to
        // be `session.stalledSince ?? Date.now()` with no check on the state it
        // was held FROM. `stalledSince` is only ever read while attentionState
        // is 'stalled' (AttentionBanner is the sole consumer). Fourteen places
        // in this file write `attentionState: 'ok'` and only five of them also
        // clear the stamp — the other nine (both TRANSCRIPT_USER_MESSAGE
        // branches, both NATIVE_TOOL_PREPARING branches, both TRANSCRIPT_TOOL_USE
        // branches, TRANSCRIPT_TOOL_RESULT, and both PERMISSION_REQUEST
        // branches) leave it set. Any of those landing between two parks left
        // the SECOND card counting from the FIRST park, so a turn that parked,
        // resumed, and parked again would read "no response for 6m 12s" three
        // seconds in. Gating on the state the stamp belongs to fixes the whole
        // family at the ONE place the field is written, instead of adding nine
        // `stalledSince: null` lines and forgetting the tenth.
        stalledSince: action.stalled
          ? (session.attentionState === 'stalled' ? (session.stalledSince ?? Date.now()) : Date.now())
          : null,
        // Same lifetime rule as stallWarning: present on the announcing heartbeat,
        // cleared by the next plain one (which the first real chunk triggers).
        //
        // EXCEPT when this heartbeat is a stall warning or the stalled card:
        // neither carries promptProcessing of its own, and nulling it there
        // wiped the progress readout mid-prefill, so the percentage appeared to
        // reset itself (Destin, 2026-07-26). A stall means "still waiting", not
        // "prefill ended" — the reading it was showing is still the truth.
        promptProcessing: action.promptProcessing
          ?? ((action.stallWarning || action.stalled) ? session.promptProcessing : null),
      });
      return next;
    }

    // Manual stall Retry: erase the abandoned attempt's segments from the
    // current turn BEFORE its re-run streams. Without this the re-run's deltas
    // merge into the same segment by partId and the user reads the half
    // sentence twice — which is exactly why the AUTOMATIC retry has always
    // refused to run after content streamed.
    case 'NATIVE_PARTS_DROPPED': {
      const session = next.get(action.sessionId);
      if (!session || !session.currentTurnId) return state;
      const turn = session.assistantTurns.get(session.currentTurnId);
      if (!turn) return state;
      const drop = new Set(action.partIds);
      // Fix (cross-task review defect): part ids are NOT unique within a turn.
      // The AI SDK's part id falls back to the literal 'text-0' when the
      // provider omits one, and a turn can span multiple steps (each tool
      // call starts a new step), so the SAME id can legitimately appear on
      // an earlier, already-finished step's text as well as on the abandoned
      // attempt being retried. A plain `.filter()` over the whole segment
      // list — the old approach — deletes every match, including finished
      // paragraphs and tool calls the user already read/ran. That is worse
      // than the duplicate-text bug this erase exists to prevent.
      //
      // The abandoned attempt's segments are always the MOST RECENT ones in
      // the turn, so walk from the END and remove only the TRAILING run of
      // matching segments, stopping at the first one that doesn't match.
      // Everything before that boundary is earlier, finished work and must
      // survive untouched — a tool-group (or plan) segment carries no
      // partId at all, so it always counts as non-matching and stops the
      // walk, which is what keeps this safe: a tool-group segment always
      // separates one text step from the next.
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

    // --- Transcript watcher actions ---

    case 'TRANSCRIPT_USER_MESSAGE': {
      // Subagent briefing: Claude Code writes the parent's Task prompt as the
      // first user-role line of the subagent's JSONL. The SubagentWatcher
      // stamps those events with parentAgentToolUseId. Drop them here — the
      // briefing is already visible in the parent Agent card's Briefing
      // section, so appending it to the main timeline created a duplicate
      // "message sent by the user" bubble. Mirrors the guard that
      // TRANSCRIPT_ASSISTANT_TEXT / TOOL_USE / TOOL_RESULT already have.
      if (action.parentAgentToolUseId) return state;
      let session = next.get(action.sessionId);
      if (!session) return state;

      // Replay/live dedup: a renderer-crash reload replays this session's
      // transcript from disk while live events still arrive. If this uuid was
      // already applied, drop it — otherwise it appends a duplicate bubble
      // (there is no pending match on the second delivery). See seenUuids.
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      if (!action.slashCommand) session = { ...session, transcriptTurnUuid: action.uuid };
      // An unstamped local end closes the lane; only a recorded new user turn
      // opens it, on the host's clock (never on the optimistic renderer clock).
      if (session.usageProgressAt === Infinity) {
        session = { ...session, usageProgressAt: action.timestamp };
      }
      const seenUuids = action.uuid
        ? markSeen(session, action.uuid)
        : session.seenUuids;

      // Legacy native FIFO drain-side removal remains independent of the pending
      // timeline match: a queued message has no optimistic bubble and joins the
      // timeline only here, at its true drain position. Legacy rows have no epoch
      // and still use oldest-content matching; host-owned Claude rows must not.
      let queuedMessages = session.queuedMessages;
      // WHY: epoch-bearing Claude rows are authoritative host identities. Matching a
      // fresh "hi" must not hide a different, still-paused "hi"; only QUEUE_SYNCED retires it.
      const queuedIdx = queuedMessages.findIndex((q) => !q.sendEpoch && q.content === action.text);
      if (queuedIdx !== -1) {
        queuedMessages = [
          ...queuedMessages.slice(0, queuedIdx),
          ...queuedMessages.slice(queuedIdx + 1),
        ];
      }

      // Find the OLDEST pending entry with matching content and confirm it
      // (clear the `pending` flag). This replaces the old last-10-entries
      // content-match dedup, which suppressed legitimate rapid-fire repeats.
      // Oldest-first so two identical optimistic bubbles get confirmed by two
      // transcript events in order.
      let confirmedIdx = -1;
      // The matched entry, captured where the loop already narrowed it to a
      // user entry. WHY (2026-09-16 A3): this used to be re-read from the
      // timeline below behind an `if (entry.kind !== 'user') return state`
      // type guard — unreachable, but with markSeen above appending in place a
      // `return state` after it would record the uuid without applying the
      // message. Capturing the narrowed entry removes the guard and the hazard.
      let confirmedEntry: Extract<TimelineEntry, { kind: 'user' }> | null = null;
      // A queue send's bubble is confirmed by identity first (queue-bubbles.ts): Claude Code records the queue's wording.
      confirmedIdx = boundPendingIndex(session.timeline, action.uuid);
      if (confirmedIdx >= 0) confirmedEntry = session.timeline[confirmedIdx] as Extract<TimelineEntry, { kind: 'user' }>;
      // Two passes: bubbles still waiting first, given-up ones (stale-sends.ts) only after — else a retyped "yes" confirmed the lost one.
      for (let k = 0, n = session.timeline.length; confirmedIdx < 0 && k < 2 * n; k++) {
        const i = k % n, entry = session.timeline[i];
        if (
          entry.kind === 'user' &&
          entry.pending === true && (k < n) !== !!entry.sendStale &&
          // WHY: a directly refused native draft was never accepted; older identical history cannot confirm it.
          // Ordinary send-outcome notes may still be corrected by a later real echo (especially Claude Code).
          !entry.sendRefused &&
          sameUserMessage(entry.message, action.text)
        ) {
          confirmedIdx = i;
          confirmedEntry = entry;
          break;
        }
      }

      if (confirmedIdx >= 0 && confirmedEntry) {
        const entry = confirmedEntry;
        // Confirming clears `pending`. Rebuilt object (rather than spreading
        // entry) so any stale extra field is dropped, not carried forward —
        // this arm only ever matches a `sent`-path bubble (Task 12: a queued
        // send no longer writes one at all), so in practice there's nothing
        // stale to drop today, but the rebuild-not-spread discipline stays.
        const confirmed: TimelineEntry = {
          kind: 'user',
          message: entry.message,
          pending: false,
          uuid: action.uuid,
        };
        // Placed where the transcript recorded it — after everything already confirmed,
        // above the bubbles still waiting — not left where it was drawn at send time
        // (see appendAbovePending).
        const timeline = appendAbovePending(
          [...session.timeline.slice(0, confirmedIdx), ...session.timeline.slice(confirmedIdx + 1)],
          confirmed,
        );
        next.set(action.sessionId, {
          ...session,
          timeline,
          seenUuids,
          queuedMessages,
          // A confirmed slash command leaves the turn state as the send left it (see below).
          ...(action.slashCommand ? {} : {
            isThinking: true,
            currentGroupId: null,
            currentTurnId: null,
            attentionState: 'ok' as const,
          }),
        });
        return next;
      }

      // G-1: a finished background command's notice folds into the Bash card
      // that started it — one turn may carry several (D8). The model still
      // reads this turn, so the turn boundary below is kept; only the bubble
      // is not appended. A record the live push already set is never
      // overwritten (it has the real tail); a missing or still-'running' one
      // is filled from the meta so a resumed transcript reads correctly.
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

      // Specialists 1c: a BACKGROUND specialist's delivered report folds back
      // into the Task card that hired it (Destin's 1b directive — background
      // and foreground render alike; the foreground report is that card's
      // tool result). The parent model still reads this turn as its input, so
      // the turn boundary below (isThinking, fresh turn) is kept; only the
      // bubble is not appended. Falls through to the standalone card when the
      // launching Task card is not on this timeline (older sessions, a report
      // replayed without its card).
      // G-1: a shell-complete turn carries the OTHER meta shape and is folded
      // into its Bash card above — never into a specialist card. A
      // shell-running mark (2026-09-16) has no card to fold into either; only
      // the specialist shape (kind undefined) is looked up here.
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

      // Drop the redundant `/compact` echo (see isCompactCommandEcho) while
      // keeping every other effect of the event — turn state, seenUuids, queue
      // drain — since those are what tell the rest of the UI a turn is running.
      // This sits BELOW the confirm arm on purpose: a bubble that already
      // exists optimistically must still be confirmed, or it stays `pending`
      // forever and useSubmitConfirmation fires a stray recovery keystroke.
      // The /clear echo too, when read from its command tags: the clear draws its own marker.
      const suppressBubble = isCompactCommandEcho(action.text)
        || (action.slashCommand === true && /^\/clear(\s|$)/.test(action.text.trim()));

      // No pending match — a queued message being drained (Task 12's true-
      // position confirm: this is the ONLY place its timeline entry gets
      // created, at the end), a remote/replay client, or the user typed
      // directly into the terminal. Append as a new confirmed entry.
      const message = recordedUserMessage(nextMessageId(), action);

      next.set(action.sessionId, {
        ...session,
        // `injected` rides only this append path on purpose: a host-injected
        // turn never has an optimistic pending bubble to confirm (nobody typed
        // it), so it can only ever land here.
        timeline: suppressBubble ? session.timeline : appendAbovePending(session.timeline, {
          kind: 'user', message, pending: false, uuid: action.uuid,
          ...(action.injected ? { injected: action.injected } : {}),
          ...(action.injectedMeta ? { injectedMeta: action.injectedMeta } : {}),
        }),
        seenUuids,
        queuedMessages,
        // A slash command starts no turn: many commands get no reply, and a device that did not
        // send it would stay "thinking" with nothing to end it (2026-09-11 order investigation).
        ...(action.slashCommand ? {} : {
          isThinking: true,
          currentGroupId: null,
          currentTurnId: null,
          // Fresh activity from the transcript → chat view is back in sync,
          // so any stale attention banner should disappear.
          attentionState: 'ok' as const,
        }),
      });
      return next;
    }

    case 'TRANSCRIPT_ASSISTANT_TEXT': {
      // Subagent event: route into the parent Agent tool's nested timeline.
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Replay/live dedup (see seenUuids): drop a text line already applied.
      // CC uuids are stable per line; native deltas each get a unique uuid, so
      // this only fires on a genuine replay/live overlap — never on distinct
      // streaming deltas (which merge by partId below).
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      const seenUuids = action.uuid
        ? markSeen(session, action.uuid)
        : session.seenUuids;

      // Fix (2026-09-02, bubble grouping): some models stream NEWLINE-ONLY text
      // chunks between and after the tool calls they compose (DeepSeek V4 Flash
      // over OpenRouter, seen live). Each one used to open a new text segment —
      // and every text segment opens a bubble — so three tools in one step
      // rendered as three bubbles, a bare empty bubble followed the last tool,
      // and a stop pressed during the next step's "\n" put "Interrupted." in a
      // bubble of its own. Whitespace that cannot join an open paragraph carries
      // nothing, so it is dropped HERE, at the segment list every renderer
      // (chat, buddy feed, remote) reads — not hidden downstream. Whitespace
      // inside an open paragraph still merges: paragraph breaks must survive.
      // Claude Code's watcher trims whole blocks, so this only fires on the
      // native runtime and on replayed native history. Counted as activity
      // (not output): nothing filled a bubble, so the thinking indicator stays.
      // Pinned by tests/bubble-grouping-scenarios.test.tsx.
      if (isBlankDelta(action.text) && !mergesIntoOpenSegment(session, 'text', action.partId)) {
        next.set(action.sessionId, { ...session, seenUuids, lastActivityAt: Date.now() });
        return next;
      }

      const { assistantTurns, timeline, currentTurnId } = getOrCreateTurn(session, action.timestamp);
      const turn = assistantTurns.get(currentTurnId)!;
      // Native runtime: same-partId deltas merge into the last text segment
      // (identical semantics to the reasoning path). No partId → CC's
      // whole-block append, unchanged.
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
      // Task 2.4: Capture model on first text of the turn so the model pill is
      // visible while the turn is in-flight. `?? turn.model` preserves the
      // existing value when a later text chunk arrives without a model, so we
      // never clobber a previously-captured model with null.
      assistantTurns.set(currentTurnId, {
        ...turn,
        segments,
        model: action.model ?? turn.model,
      });

      next.set(action.sessionId, {
        ...session, assistantTurns, timeline, currentTurnId, seenUuids,
        currentGroupId: null, // next tool_use creates a new group
        lastActivityAt: Date.now(),
        // A reply from a LATER turn carries the model that really answered, so it replaces the host's announcement (R5-4a); the turn that
        // was already running when the announcement came keeps the old model's name on its text and must not undo it.
        ...(session.modelAnnounced && action.model && !isPlaceholderModelId(action.model) && currentTurnId !== session.modelAnnounced.turnId
          ? { modelAnnounced: null } : {}),
        // Visible OUTPUT arrived (not merely activity). The thinking indicator
        // suppresses itself while this is fresh — a filling bubble is already proof
        // the model is alive, so a spinner beside it is noise.
        lastOutputAt: Date.now(),
        attentionState: 'ok',
        // Real answer text resumed → dismiss any pending stall countdown.
        stallWarning: null,
        stalledSince: null,
        // Output means PREFILL IS OVER. Leaving the readout set let it resurface
        // during any generation pause longer than the indicator's 2s streaming
        // window, showing "Reading your prompt — N%" mid-generation — the exact
        // thing that copy is not supposed to do (2026-07-28 audit).
        promptProcessing: null,
      });
      return next;
    }

    // Streaming reasoning chunk with text payload. Reasoning arrives as
    // per-token deltas merged into one segment by partId — UNLIKE the
    // TRANSCRIPT_ASSISTANT_TEXT path, which appends each event as a whole
    // block in its own new segment.
    case 'TRANSCRIPT_ASSISTANT_REASONING': {
      // Specialists 1c: a child's reasoning goes into its Task card, not here.
      if (action.parentAgentToolUseId) return applySubagentEvent(state, action);
      const session = next.get(action.sessionId);
      if (!session) return state;
      // WHY: reasoning overlaps pages/live feeds just like text. Its source
      // identity must remain available when a page discovers a later boundary.
      if (action.uuid && session.seenUuids.has(action.uuid)) return state;
      const seenUuids = action.uuid ? markSeen(session, action.uuid) : session.seenUuids;

      // Same whitespace rule as TRANSCRIPT_ASSISTANT_TEXT above: a blank
      // reasoning chunk that cannot join open reasoning would render as a
      // "Show reasoning" toggle over nothing.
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
        // Visible OUTPUT arrived (not merely activity). The thinking indicator
        // suppresses itself while this is fresh — a filling bubble is already proof
        // the model is alive, so a spinner beside it is noise.
        lastOutputAt: Date.now(),
        attentionState: 'ok',
        // Real reasoning resumed → dismiss any pending stall countdown.
        stallWarning: null,
        stalledSince: null,
        // Same as the text path: reasoning IS output, so prefill has ended.
        promptProcessing: null,
      });
      return next;
    }

    case 'TRANSCRIPT_TURN_COMPLETE': {
      // A sub-agent's end_turn must NOT reach into parent state. Without
      // this guard the parent turn's `model` gets overwritten with the
      // sub-agent's model (the status-bar pill silently flips, and the
      // drift-reconciliation effect in App.tsx persists it via
      // setPreference), and endTurn() prematurely tears down the parent's
      // in-flight turn — flagging the still-running Task tool as failed
      // and tripping the attention banner. Mirrors the same guard on
      // TRANSCRIPT_ASSISTANT_TEXT / TOOL_USE / TOOL_RESULT above. We don't
      // delegate to applySubagentEvent here because a sub-agent's end_turn
      // produces no visible nested segment — the parent's own tool-result
      // for the Task tool is what completes the agent in the UI.
      if (action.parentAgentToolUseId) return state;
      const session = next.get(action.sessionId);
      if (!session) return state;

      // Attach completion metadata to the completing turn before clearing
      // turn-scoped state via endTurn(). currentTurnId is the in-flight turn;
      // if it's already null (turn-complete arrived before any assistant
      // content), an ABNORMAL stopReason mints a segment-less turn to carry
      // it — see below. Resolve WHICH turn gets stamped first, then stamp
      // once, so the mint path can never drift from the normal path's field
      // policy (it did, briefly: `model: action.model` vs `?? turn.model`).
      // Shared predicate (chat-types.ts): the mint below and the render gates
      // must agree on what "abnormal" means, or a minted turn gets dropped —
      // or a droppable one minted.
      const abnormalStop = abnormalStopReason(action.stopReason);
      let assistantTurns = new Map(session.assistantTurns);
      let timeline = session.timeline;
      let seenUuids = session.seenUuids;
      let targetTurnId = session.currentTurnId;
      let mintedTimestamp: number | null = null;
      if (!targetTurnId && abnormalStop && !session.seenUuids.has(action.uuid)) {
        // Empty-step recovery (spec 2026-08-21, decision 4): assistant turns
        // are minted by CONTENT actions, so a turn whose every step was
        // contentless has no entry to carry its honest stopReason — the
        // worst-case shape of the empty_response bug would still render as
        // unexplained silence. Create the (segment-less) turn here so the
        // footer has something to attach to. Normal completions keep the
        // long-standing skip: an end_turn with no content carries no signal
        // worth a timeline row.
        // The seenUuids guard keeps this branch IDEMPOTENT: the watcher's
        // re-emit contract and re-dock replay both re-deliver turn-complete
        // (readNewLines: "the reducer absorbs them"), and content actions are
        // uuid-deduped on replay so currentTurnId stays null — without the
        // guard every replay would append a fresh ghost turn + timeline row.
        const created = getOrCreateTurn(session);
        assistantTurns = created.assistantTurns;
        timeline = created.timeline;
        targetTurnId = created.currentTurnId;
        // Replay delivers the original event: stamp the turn with the event's
        // own time, not Date.now() (which would show the re-dock time).
        mintedTimestamp = action.timestamp;
      }
      // Recorded for the stamp path, the mint path AND the totals below.
      //
      // Originally this was `if (abnormalStop)`: a live abnormal completion
      // stamped onto a content turn must not re-mint as a ghost when the same
      // event replays into existing state (content actions get deduped, so the
      // replayed turn-complete arrives with currentTurnId null).
      //
      // It is now unconditional, because the totals accumulation below needs
      // the same protection and normal end_turn is the common case. The
      // watcher's re-emit contract and re-dock replay both RE-DELIVER
      // turn-complete (readNewLines: "the reducer absorbs them"), and
      // addTurnUsage is not idempotent — a re-dock would have added the turn's
      // tokens a second time. That was latent until now only because nothing
      // read a Claude Code session's totals; the In:/Out:/Cached: chips do.
      // Widening the set cannot disturb the mint branch, which additionally
      // requires abnormalStop.
      // WHY: a Claude Code line holding the reply text AND the end-of-turn stop
      // reason emits assistant-text and turn-complete with the SAME uuid. The
      // text event already marks that uuid seen, so checking the bare uuid made
      // this event look like a replay and dropped the turn's tokens. Counting
      // gets its own key so only a real second delivery of turn-complete skips.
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
            // Preserve any model already captured on the turn (e.g. from
            // assistant-text in Task 2.4) — only override when the action
            // carries one. The two should agree when both are present.
            model: action.model ?? turn.model,
            anthropicRequestId: action.anthropicRequestId,
            sourceCompletionUuid: action.uuid,
            usage: action.usage,
            ...(mintedTimestamp !== null ? { timestamp: mintedTimestamp } : {}),
          });
        }
      }

      // Session totals (spec §2). A SUBAGENT's turn-complete is skipped on
      // purpose: a specialist's spend arrives once, as a subagent-usage event
      // carrying the whole run (native-session-host.ts), and counting both
      // would double it. Everything else — including a Claude Code turn,
      // which carries no costUsd and so contributes tokens only — accumulates.
      //
      // Fix (Finding 3, 2026-08-26): this used to be a ternary keyed on
      // `action.parentAgentToolUseId`, but that branch can never be true here —
      // the identical `if (action.parentAgentToolUseId) return state;` guard at
      // the top of this case already exits before this line is ever reached. A
      // specialist's own turn-complete never reaches here. This matters because
      // a later change will deliver a specialist's whole run as its own event;
      // counting both that event AND a (currently impossible) subagent
      // turn-complete here would double a user's tokens and cost.
      // `alreadyCounted` (above) is what makes this safe to run on a replayed
      // event: the tokens are added exactly once per turn uuid, no matter how
      // many times the watcher re-delivers it.
      const totals = alreadyCounted ? session.totals : addTurnUsage(session.totals, action.usage ?? {});

      // A completed turn carries a MEASURED prompt-token count, which always
      // beats the re-based figure a /compact or /clear left behind — so drop the
      // override here rather than letting it outlive the measurement that
      // supersedes it. Written unconditionally: this is one assignment of null on
      // an object literal that is being rebuilt anyway.
      next.set(action.sessionId, { ...session, timeline, seenUuids, totals, contextUsedOverride: null, ...endTurn(session, undefined, assistantTurns, action.timestamp) });
      return next;
    }

    // One finished specialist's TOTAL spend, folded into the PARENT's totals
    // (spec §2). This is the other half of the WHY block just above: the
    // child's own turn-complete is never counted, so this event is where a
    // delegated run's tokens and dollars enter the numbers — exactly once.
    //
    // Deliberately does NOT delegate to applySubagentEvent even though it
    // carries parentAgentToolUseId. That helper builds the nested CARD's
    // segments; this event has nothing to draw. It is bookkeeping, not
    // conversation: no timeline entry, no turn state touched, so a background
    // specialist that finishes between the parent's turns cannot end a turn
    // that isn't running.
    case 'TRANSCRIPT_SUBAGENT_USAGE': {
      const session = state.get(action.sessionId);
      // ORPHAN guard: a report for a session this window doesn't hold changes
      // nothing, and must never MINT one — a ghost conversation whose only
      // content is a dollar figure would be worse than a missing number.
      // Returning `state` itself (not the `next` copy) keeps the
      // useSyncExternalStore snapshot referentially stable on a no-op.
      if (!session) {
        // Task 23 item 3. Dropping this silently loses a real dollar figure:
        // the specialist's tokens and cost are then counted NOWHERE, and the
        // parent's total is quietly short with nothing to trace it back to.
        // It should be impossible (SESSION_INIT runs before any transcript
        // event reaches the reducer), so if it ever happens this line is the
        // only trace anyone will have.
        //
        // WHY here and NOT on the dedup branch below: a second delivery of the
        // same report is EXPECTED — a resume replays the parent's record while
        // the live stream may still be delivering. Warning there would print
        // during ordinary healthy use, which is how a warning stops being read.
        console.warn(`[chat] subagent-usage arrived for session ${action.sessionId}, which this window does not hold — that specialist's tokens and cost are counted nowhere`);
        return state;
      }
      // Task 25 item 3 — deliberately silent, unlike the missing-session branch
      // above. emitSubagentUsage types `usage` as required, so a missing one is
      // not a lost dollar figure: it is a malformed or legacy persisted event
      // that never carried tokens or cost to begin with. Nothing to count means
      // nothing to warn about — this is not a fourth silent hole.
      if (!action.usage) return state;
      // DEDUP on uuid: resume replays the parent's whole record while the live
      // stream may still be delivering, and counting one specialist twice
      // would double the session's reported cost.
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
      // WHY: receipts and frame-batched/fill events can arrive after a newer user turn.
      if (action.type === 'DIRECT_STOP_CONFIRMED' && (!session.isThinking || session.transcriptTurnUuid !== action.userUuid)) return state;

      // User interrupted (ESC or equivalent): mirror TRANSCRIPT_TURN_COMPLETE
      // but hardcode stopReason='interrupted' so the AssistantTurnBubble
      // footer renders "Interrupted" under the affected turn. Then endTurn()
      // clears turn-scoped state and flips in-flight tools in this turn to
      // failed with error 'Turn interrupted' (vs. 'Turn ended' for normal
      // completion) so the tool card distinguishes user-cancelled.
      const assistantTurns = interruptedAssistantTurns(session);

      // The tokens this turn had already spent. Bookkeeping ONLY — deliberately
      // not stamped onto the turn's own `usage`, because an abandoned turn has no
      // contextUsedTokens and the context gauge would fall back to summing every
      // step's prompt, which re-counts the history once per step (the exact
      // number StatusBar's WHY warns about). Totals take the sum; the gauge keeps
      // the last MEASURED occupancy.
      const totals = action.usage && !session.seenUuids.has(action.uuid)
        ? addTurnUsage(session.totals, action.usage)
        : session.totals;
      next.set(action.sessionId, {
        ...session,
        totals,
        // Even an interrupt with no usage is a consumed lifecycle event.
        seenUuids: markSeen(session, action.uuid),
        ...endTurn(session, 'Turn interrupted', assistantTurns, action.timestamp),
      });
      return next;
    }

    case 'TRANSCRIPT_REPLAY_COMPLETE': {
      const session = next.get(action.sessionId);
      if (!session) return state;
      // A live re-dock replays the same history while a tool is genuinely
      // running. Only main can tell the two apart, and only for native
      // sessions (`entry.inFlight`); it reports false when it cannot affirm
      // idleness, so an unknown session is left exactly as it was.
      // G-1 (spec §5.7): applied whether or not the session is idle — it only
      // touches cards that got NO live record from the replay just before this.
      const orphaned = markOrphanedShellRuns(session.toolCalls, session.parkedShellRuns);
      // The command list shows the same "stopped when the app quit" the card does.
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
      // Reuse endTurn rather than inventing a second notion of "tool that never
      // finished" — it fails orphaned running/awaiting cards AND clears the
      // in-flight turn state (isThinking, currentTurnId), which replay had left
      // looking like a live turn.
      // The message is deliberately not "complete": we do not know whether the
      // tool finished before the process died, and a card claiming success for
      // work that may never have run is the misleading-success failure
      // docs/error-message-standards.md exists to prevent.
      // NOTE the asymmetry with NATIVE_SESSION_ERROR, which spreads endTurn() and then RE-ASSERTS attentionState/errorMessage: endTurn
      // resets attentionState to 'ok' and clears errorMessage, which would wipe an error banner and unblock the input gate
      // (pty-input-gate.ts keys on attentionState !== 'ok').
      //
      // WHY it is re-asserted here now (one-core R5-2): this used to be safe only because no replay landed on a session holding an error
      // (a window that inherited a session started from a blank slot). A screen that is filled by `session:open` replays the record's
      // recent past FIRST (a provider error is a live-only event, so it is in that past) and then this marker, so the marker lands on
      // exactly such a session. An error the turn died of is not something "the session was closed" undoes.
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
