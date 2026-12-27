import type { TranscriptEvent } from '../../shared/types';
import type { ChatAction } from './chat-types';
import { clearDividerId } from '../../shared/divider-ids';
import { CLAUDE_ALIASES, CLAUDE_ALIAS_LABELS, type ClaudeAlias } from '../../shared/model-ids';
import { nativeModelLabel } from '../../shared/native-model-label';
import { messageArrived } from './unconfirmed-sends';

/** The divider's model name as the status chip reads it; a model with no alias is already a
 *  name. */
function switchedModelLabel(model: string): string {
  if ((CLAUDE_ALIASES as readonly string[]).includes(model)) return CLAUDE_ALIAS_LABELS[model as ClaudeAlias];
  return /\s/.test(model) ? model : (nativeModelLabel(model) || model);
}

/**
 * ONE transcript event → the reducer actions that draw it. Shared by the main window's live
 * stream, the buddy's (state/screen-feed.ts) and history pages (`pageEventToActions`). Pure:
 * callers own store and batching.
 *
 * `live: false` is history, so conditions that only mean something mid-turn are dropped:
 * heartbeats and progress, `replay-complete`, the /clear gauge re-base, CC resume summaries.
 * The saved retry marker (`dropPart`), `session-error`, native compaction boundaries and
 * compaction cost bookkeeping do replay.
 * Unknown types return [] (Kotlin sends a 'streaming-text'): never throw in an IPC listener.
 */
/** Failure kinds/codes whose saved note would be stale on reopen ('temporary' also covers
 *  no-internet, load-busy and rate limits). An absent kind is NOT transient. */
const TRANSIENT_ERROR_KINDS = new Set(['temporary']);
const TRANSIENT_ERROR_CODES = new Set(['no-internet', 'chatgpt-signin-expired', 'chatgpt-signin-required']);
function isTransientSavedError(kind?: string, code?: string): boolean {
  return (!!kind && TRANSIENT_ERROR_KINDS.has(kind)) || (!!code && TRANSIENT_ERROR_CODES.has(code));
}

export interface EventToActionOptions {
  live: boolean;
  /**
  /** Live only: this window ran /compact and awaits the summary. Gates legacy CC markers. */
  compactionPending?: boolean;
  /** Only hosts without a session record may infer CC completion from pending state. */
  allowLegacyCompaction?: boolean;
  /** The page holds the actual /compact command before this summary. */
  restoreCompaction?: boolean;
  /** Live only: the statusline's context reading, for the "after" figure when the event has
   *  none. The buddy passes null. */
  fallbackContextTokens?: number | null;
}

export function eventToAction(event: TranscriptEvent, opts: EventToActionOptions): ChatAction[] {
  // The wire can lack `data`; `{}` keeps every case's `?? ''` default working.
  const ev = (event.data ? event : { ...event, data: {} }) as TranscriptEvent;
  const sessionId = ev.sessionId;
  const { uuid, timestamp } = ev;

  // Switch on `ev.type` itself: only property access narrows `ev.data`.
  switch (ev.type) {
    case 'user-message': {
      // Claude Code's queue names them `attachedFiles`; the other two kinds record what was attached as `attachments`.
      const files = ev.data.attachedFiles?.length ? ev.data.attachedFiles : ev.data.attachments;
      // No text and no files would draw an empty bubble. A file sent with no words has text ''
      // and must pass, or the sender's bubble is never confirmed.
      if (!ev.data.text && !files?.length) return [];
      // the chat shows this line now: typing the same words again is a new message (live lines and history both pass here)
      if (ev.data.sendId) messageArrived(ev.data.sendId);
      return [{
        type: 'TRANSCRIPT_USER_MESSAGE',
        sessionId,
        uuid,
        text: ev.data.text,
        timestamp,
        ...(ev.data.sendId ? { sendId: ev.data.sendId } : {}),
        // A slash command starts no turn.
        slashCommand: ev.data.slashCommand,
        ...(files?.length ? { attachedFiles: files } : {}),
        // Host-injected turn (a delivered specialist report).
        injected: ev.data.injected,
        injectedMeta: ev.data.injectedMeta,
        // Lets the reducer drop a subagent's briefing.
        parentAgentToolUseId: ev.data.parentAgentToolUseId,
        agentId: ev.data.agentId,
      } as ChatAction];
    }
    case 'user-interrupt':
      return [{
        type: 'TRANSCRIPT_INTERRUPT',
        sessionId,
        uuid,
        timestamp,
        // Claude Code names the kind; native omits it.
        kind: ev.data.kind,
        // Native only: no turn-complete follows an interrupt, so its tokens count here.
        usage: ev.data.usage,
      } as ChatAction];

    case 'assistant-text':
      return [{
        type: 'TRANSCRIPT_ASSISTANT_TEXT',
        sessionId,
        uuid,
        text: ev.data.text ?? '',
        timestamp,
        model: ev.data.model,
        // Claude Code's error label; the chat draws a sign-in card from it.
        apiError: ev.data.apiError,
        // Native: same partId merges into the last segment.
        partId: ev.data.partId,
        // Routes a subagent's text into its Agent card.
        parentAgentToolUseId: ev.data.parentAgentToolUseId,
        agentId: ev.data.agentId,
      } as ChatAction];

    case 'assistant-thinking': {
      // Text = real reasoning. Truthiness on purpose: an empty string stays a heartbeat.
      if (ev.data.text) {
        return [{
          type: 'TRANSCRIPT_ASSISTANT_REASONING',
          sessionId,
          uuid,
          text: ev.data.text,
          timestamp,
          partId: ev.data.partId,
          parentAgentToolUseId: ev.data.parentAgentToolUseId,
        } as ChatAction];
      }
      // The saved retry marker replays too: it follows the part it discards, and without it a
      // reopened chat shows the discarded half-answer glued before the real one.
      if (!opts.live) {
        return ev.data.dropPart
          ? [{ type: 'NATIVE_PARTS_DROPPED', sessionId, partIds: ev.data.dropPart.partIds } as ChatAction]
          : [];
      }
      // No text = a lifecycle heartbeat, live only.
      const out: ChatAction[] = [];
      // Preparing tool card, in addition to the heartbeat (which clears the previous phase's
      // progress line).
      if (ev.data.toolPreparing) {
        out.push({
          type: 'NATIVE_TOOL_PREPARING',
          sessionId,
          toolCallId: ev.data.toolPreparing.toolCallId,
          toolName: ev.data.toolPreparing.toolName,
          chars: ev.data.toolPreparing.chars,
          cleared: ev.data.toolPreparing.cleared,
          timestamp,
        } as ChatAction);
      }
      // ORDER MATTERS: erase before the heartbeat, never after a retry's new text.
      if (ev.data.dropPart) {
        out.push({ type: 'NATIVE_PARTS_DROPPED', sessionId, partIds: ev.data.dropPart.partIds } as ChatAction);
      }
      out.push({
        type: 'TRANSCRIPT_THINKING_HEARTBEAT',
        sessionId,
        ...(ev.data.turnStarted ? { turnStarted: true } : {}),
        // Lets the reducer ignore a late attach; display only.
        usageProgress: ev.data.usageProgress,
        uuid,
        timestamp,
        // Native watchdog: countdown, parked, or (plain heartbeat) clear.
        stallWarning: ev.data.stallWarning,
        stalled: ev.data.stalled,
        silentMs: ev.data.silentMs,
        promptProcessing: ev.data.promptProcessing,
      } as ChatAction);
      return out;
    }

    case 'tool-use': {
      // No `as ChatAction` here, so a missing `timestamp` is a build error.
      const action: Extract<ChatAction, { type: 'TRANSCRIPT_TOOL_USE' }> = {
        type: 'TRANSCRIPT_TOOL_USE',
        sessionId,
        uuid,
        toolUseId: ev.data.toolUseId,
        toolName: ev.data.toolName,
        toolInput: ev.data.toolInput || {},
        // Places a specialist's mid-run notes by time.
        timestamp,
        parentAgentToolUseId: ev.data.parentAgentToolUseId,
        agentId: ev.data.agentId,
      };
      return [action];
    }

    case 'tool-result':
      return [{
        type: 'TRANSCRIPT_TOOL_RESULT',
        sessionId,
        uuid,
        timestamp,
        toolUseId: ev.data.toolUseId,
        result: ev.data.toolResult || '',
        isError: ev.data.isError || false,
        structuredPatch: ev.data.structuredPatch,
        backgroundTaskId: ev.data.backgroundTaskId,
        backgroundPersistent: ev.data.backgroundPersistent,
        stoppedTaskId: ev.data.stoppedTaskId,
        resumedTaskId: ev.data.resumedTaskId,
        parentAgentToolUseId: ev.data.parentAgentToolUseId,
        agentId: ev.data.agentId,
      } as ChatAction];

    case 'background-task':
      // The only signal that a card's background work ended; replays from pages too.
      if (!ev.data.backgroundTask) return [];
      return [{
        type: 'TRANSCRIPT_BACKGROUND_TASK',
        sessionId,
        uuid,
        timestamp,
        toolUseId: ev.data.toolUseId,
        taskIds: ev.data.backgroundTask.taskIds,
        status: ev.data.backgroundTask.status,
        summary: ev.data.backgroundTask.summary,
        result: ev.data.backgroundTask.result,
        ending: ev.data.backgroundTask.ending,
        exitCode: ev.data.backgroundTask.exitCode,
        parentAgentToolUseId: ev.data.parentAgentToolUseId,
      } as ChatAction];

    case 'peer-delivery':
      // What became of a message sent to another session (peer-delivery-fact.ts).
      if (!ev.data?.msgId || !ev.data.state) return [];
      return [{ type: 'PEER_DELIVERY', sessionId, msgId: ev.data.msgId, state: ev.data.state } as ChatAction];

    case 'replay-complete':
      // Synthesized by main's replay handler, never on a page: reaps cards left 'running'.
      // sessionIdle false = main can't affirm idleness, so nothing changes.
      if (!opts.live) return [];
      return [{ type: 'TRANSCRIPT_REPLAY_COMPLETE', sessionId, sessionIdle: ev.data.sessionIdle === true }];

    case 'turn-complete':
      // Coalesce undefined → null for the action type.
      return [{
        type: 'TRANSCRIPT_TURN_COMPLETE',
        sessionId,
        uuid,
        timestamp,
        stopReason: ev.data.stopReason ?? null,
        model: ev.data.model ?? null,
        anthropicRequestId: ev.data.anthropicRequestId ?? null,
        usage: ev.data.usage ?? null,
        // So a sub-agent's end_turn doesn't end the parent's turn.
        parentAgentToolUseId: ev.data.parentAgentToolUseId,
        agentId: ev.data.agentId,
      } as ChatAction];

    case 'subagent-usage':
      // A delegated run's whole spend, on the PARENT's record; uuid dedup covers page overlap.
      return [{
        type: 'TRANSCRIPT_SUBAGENT_USAGE',
        sessionId,
        uuid,
        timestamp,
        usage: ev.data.usage ?? null,
        parentAgentToolUseId: ev.data.parentAgentToolUseId,
        agentId: ev.data.agentId,
      } as ChatAction];

    case 'session-error':
      // Native only. Replays so a reopened chat keeps its error note (cleared again if newer
      // events follow; only the newest page's is carried). Transient failures are not alarmed
      // again from history: by then stale. A quiet row says the reply never finished.
      if (!opts.live && isTransientSavedError(ev.data.errorKind, ev.data.errorCode)) {
        return [{ type: 'NATIVE_REPLY_UNFINISHED', sessionId, kind: ev.data.errorCode === 'cut-off' ? 'cut-off' : 'failed' } as ChatAction];
      }
      return [{
        type: 'NATIVE_SESSION_ERROR',
        sessionId,
        timestamp,
        message: ev.data.text ?? 'The model request failed.',
        errorCode: ev.data.errorCode,
        errorKind: ev.data.errorKind,
        ...(ev.data.model ? { errorFrom: { model: ev.data.model, providerType: ev.data.providerType } } : {}),
        // Completed steps' spend, counted once by uuid.
        uuid,
        usage: ev.data.usage,
      } as ChatAction];

    case 'skill-invoked':
      // The skill's body belongs to the model's history, not the timeline.
      return [{
        type: 'TRANSCRIPT_SKILL_INVOKED',
        sessionId,
        uuid,
        timestamp,
        skillId: ev.data.skillId ?? 'skill',
        displayName: ev.data.displayName ?? ev.data.skillId ?? 'Skill',
        args: ev.data.args,
        skillPath: ev.data.skillPath,
      } as ChatAction];

    case 'context-clear': {
      // Native /clear barrier. The divider is drawn here only on a page: live, `session:live`
      // says it with the same id (main/session-live.ts nativeCleared) on every screen.
      const out: ChatAction[] = [{ type: 'CLEAR_TIMELINE', sessionId, markerId: opts.live ? undefined : clearDividerId(uuid), timestamp }];
      // The gauge moves with the barrier; live only.
      if (opts.live && ev.data.contextUsedAfter !== undefined) {
        out.push({ type: 'NATIVE_HISTORY_REWRITTEN', sessionId, uuid, contextUsedTokens: ev.data.contextUsedAfter } as ChatAction);
      }
      return out;
    }

    // Live and page alike; the uuid-based id stops one switch drawing twice. A specialist's
    // switch is not the conversation's.
    case 'model-switch':
      if (ev.data.parentAgentToolUseId || !ev.data.model) return [];
      return [{ type: 'MODEL_SWITCH_MARKER', sessionId, markerId: `model-switch-${uuid}`, timestamp, label: `Model switched to ${switchedModelLabel(ev.data.model)}` }];

    case 'compact-summary': {
      const out: ChatAction[] = [];
      // Bookkeeping first, outside the marker guard. HISTORY_PAGE_LOADED discards the re-based
      // occupancy so an older compaction can't stomp the gauge.
      if (ev.data.contextUsedAfter !== undefined || ev.data.usage) {
        out.push({
          type: 'NATIVE_HISTORY_REWRITTEN',
          sessionId,
          uuid,
          contextUsedTokens: ev.data.contextUsedAfter ?? null,
          usage: ev.data.usage,
        } as ChatAction);
      }
      // Native summaries are durable boundaries; CC's synthetic resume summaries show only
      // with a live /compact pending.
      const recorded = (!opts.live && opts.restoreCompaction === true) || ev.data.contextUsedAfter !== undefined || ev.data.contextUsedBefore !== undefined
        || ev.data.usage !== undefined || ev.data.autoCompaction !== undefined
        || ev.data.retainedFromUuid !== undefined || ev.data.compactionRecord !== undefined || ev.data.operationId !== undefined
        || ev.data.boundary !== undefined;
      if (recorded || (opts.live && opts.allowLegacyCompaction === true && opts.compactionPending)) {
        out.push({
          type: 'COMPACTION_COMPLETE',
          sessionId,
          ...(recorded ? { recorded: true } : {}),
          // Only the producer can tie success to a spinner.
          ...(ev.data.operationId !== undefined ? { operationId: ev.data.operationId } : {}),
          timestamp: ev.data.sourceTimestamp ?? timestamp,
          // A stable id dedupes a replayed marker.
          markerId: `compact-done-${uuid}`,
          // The harness's figure wins; native sessions have no statusline.
          afterContextTokens: ev.data.contextUsedAfter ?? ev.data.boundary?.tokensAfter ?? opts.fallbackContextTokens ?? null,
          beforeContextTokens: ev.data.contextUsedBefore ?? ev.data.boundary?.tokensBefore,
          // Summary text makes the marker expandable.
          ...(ev.data.summary ? { summary: ev.data.summary } : {}),
          ...(ev.data.autoCompaction ? { auto: true } : {}),
          ...(ev.data.boundary ? { ccTrigger: ev.data.boundary.trigger } : {}),
          // Native: only older messages dim.
          ...(ev.data.retainedFromUuid !== undefined ? { retainedFromUuid: ev.data.retainedFromUuid } : {}),
        } as ChatAction);
      }
      return out;
    }

    // a move between computers: the same thin divider, with the computer's own words
    case 'chat-moved':
      // (AGY_NOTE is the plain note line: a model marker would replace the one before it, and two moves show two lines)
      return [{ type: 'AGY_NOTE', sessionId, markerId: `chat-moved-${uuid}`, timestamp, label: ev.data.words }];

    default: {
      // A new TranscriptEventType without a case fails the build here.
      const unhandled: never = ev;
      void unhandled;
      return [];
    }
  }
}
