import { parsePeerDeliveryNotice } from '../shared/peer-delivery';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { EventEmitter } from 'events';
import { TranscriptEvent, StampableEvent } from '../shared/types';
import type { CompactBoundary } from '../shared/transcript-event-types';
import { SubagentIndex } from './subagent-index';
import { SubagentWatcher } from './subagent-watcher';
import { WorkflowWatcher, workflowRunDirOf } from './workflow-watcher';
import { ccProjectSlug } from './slug-encoding';
import { parseQueueWire } from '../shared/claude-queue-wire';
import { claudeAliasForModelId, isPlaceholderModelId } from '../shared/model-ids';

// ---------------------------------------------------------------------------
// parseTranscriptLine
// ---------------------------------------------------------------------------

/** Running token tally for the turn currently being parsed.
 *
 *  WHY this exists: Claude Code writes ONE assistant line per API request, and
 *  a single user turn is normally many requests — every tool call is another
 *  round trip. Only the LAST of them carries a `stop_reason` other than
 *  `tool_use`, and only that one produced a `turn-complete` event, so the usage
 *  the app recorded was one request's, not the turn's. Measured across six of
 *  Destin's real transcripts on 2026-09-03: turn-complete lines are 4-17% of the
 *  assistant lines that carry usage, so the session's Out: chip was showing
 *  roughly a twentieth of the truth (713 output tokens for a 42-hour session).
 *
 *  The native runtime never had this bug because `native-session-host.ts` sums
 *  every step of a turn before it emits turn-complete. This makes the Claude
 *  Code path do the same thing, so ONE label means ONE measurement on both.
 *
 *  Subagents cannot contaminate it: Claude Code writes Task transcripts to
 *  their own files (watched by SubagentWatcher), and a main transcript contains
 *  zero `isSidechain` assistant lines — verified across those same six files. */
export interface TurnUsageTally {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Typed prompts already read, by the entry they follow (parentUuid → text): see the re-recorded prompt check below. */
  promptsByParent?: Map<string, string>;
  /** When the latest compaction boundary line was written, until the summary after it is read: see the compact-summary branch. */
  compactBoundaryAt?: number;
  /** What that boundary line says about the compaction: who started it and how many tokens it held before and after. */
  compactBoundary?: CompactBoundary;
}

export function emptyTurnUsageTally(): TurnUsageTally {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
}

/**
 * Parses a single JSONL line from a Claude Code transcript file.
 * Returns zero or more TranscriptEvents.
 *
 * `tally` is the caller's per-session accumulator (TranscriptWatcher keeps one
 * on each WatchedSession). Every assistant line's usage is added to it, and a
 * turn-complete both reports and resets it. Omitting it keeps the OLD
 * one-request behaviour, which is only ever what a single-line unit test wants.
 *
 * `stamp: 'recorded'` stamps every event with the time Claude Code wrote on the
 * line instead of the time it was read. WHY (card #2, Destin 2026-10-21): history
 * pages read old lines NOW, so a reopened chat showed every message at the moment
 * it was reopened. The live tailer keeps 'read' (the default): its stamps feed
 * host bookkeeping that compares them with the host's own clock (session-live's
 * prompt-dismiss, session-record's progress fence), and a live line is read
 * within a second of being written, so the shown time is the same either way.
 */
export function parseTranscriptLine(
  line: string,
  sessionId: string,
  tally: TurnUsageTally = emptyTurnUsageTally(),
  stamp: 'read' | 'recorded' = 'read',
// WHY StampableEvent[] (M5): a Claude Code transcript line can only yield the types
// SubagentWatcher stamps onto a specialist's events — never replay-complete,
// session-error, context-clear, skill-invoked or subagent-usage. Declaring that
// lets the stamp be type-checked and a wrong-shaped payload below fail the build.
): StampableEvent[] {
  let parsed: any;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }

  // The line's own time. Fail closed (0) when absent/unparseable — a result
  // with no recorded time is treated as history, never as fresh.
  const parsedTs = Date.parse(parsed?.timestamp);
  const recordedAt = Number.isFinite(parsedTs) ? parsedTs : 0;
  // A line with no recorded time falls back to the read time even for history:
  // a wrong-but-recent time beats no time at all.
  const timestamp = stamp === 'recorded' && recordedAt ? recordedAt : Date.now();

  // A task-notification Claude Code only ever wrote as a `queue-operation` enqueue line (~2% of Bash
  // background ends measured 2026-10-22, e.g. task b61arikpe): no user line and no attachment follows,
  // so without this the card spins until the session exits (audit A6). The same notice may ALSO arrive
  // as a user line or attachment — applying a notice twice is harmless (it settles the same card the
  // same way), so there is no cross-line dedup here. The line has no uuid; its time is its identity.
  if (parsed?.type === 'queue-operation' && parsed.operation === 'enqueue' && typeof parsed.content === 'string') {
    return taskNotificationEvents(parsed.content, sessionId, `queue:${parsed.timestamp ?? ''}`, timestamp);
  }

  // A message typed while Claude is still working. Claude Code records it ONLY as a queued_command
  // attachment (no ordinary user line follows), and skipping it with every other non-user line left
  // the typing device's bubble unconfirmed at the bottom of its chat while every other device never
  // showed the message (Destin, 2026-09-11: "messages not always appearing in the same order on the
  // desktop and the remote client"). Measured on the 400 newest local transcripts: 84 typed, 1,218
  // background-task notices, and no ordinary user line repeating a queued message.
  // A background task's end notice that arrived while Claude was mid-turn is
  // recorded ONLY as a queued attachment (no user line follows it), so it has
  // to be read here or that task's card spins forever (2026-09-24).
  const queuedNotice = queuedTaskNotificationText(parsed);
  if (queuedNotice !== null) {
    return taskNotificationEvents(queuedNotice, sessionId, parsed.uuid || '', timestamp);
  }

  const queuedText = queuedPromptText(parsed);
  if (queuedText !== null) {
    if (!queuedText) return [];
    return [{ type: 'user-message', sessionId, uuid: parsed.uuid || '', timestamp, data: queueWireData(queuedText) }];
  }

  // WHY remember the boundary: Claude Code now PRECOMPUTES compaction summaries in the background (compactMetadata.precomputed),
  // so the summary line keeps the time it was written, minutes or hours BEFORE the compaction happened. The boundary line written
  // just ahead of it carries the real time. Without it a /compact's summary looked older than the /compact itself, the computer
  // refused to match the two (session-live prepareTranscript), and three minutes later said "Compaction may have failed".
  // Not matched by parentUuid: attachment lines usually sit between the two (owner's transcripts, 2026-12).
  if (parsed?.type === 'system' && parsed.subtype === 'compact_boundary') {
    if (recordedAt) tally.compactBoundaryAt = recordedAt;
    // WHY the trigger: it is Claude Code's own word that a compaction really happened here. The app used to infer that from a typed
    // /compact beside the summary, so automatic ones drew nothing, and typed ones lost their divider on reopening once Claude Code
    // began writing the command AFTER its summary (2026-12).
    const meta = parsed.compactMetadata;
    const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
    tally.compactBoundary = meta?.trigger === 'auto' || meta?.trigger === 'manual'
      ? { trigger: meta.trigger, tokensBefore: count(meta.preTokens), tokensAfter: count(meta.postTokens) } : undefined;
    return [];
  }

  // Only process user / assistant message lines
  if (parsed.type !== 'user' && parsed.type !== 'assistant') {
    return [];
  }
  if (!parsed.message) {
    return [];
  }

  const uuid: string = parsed.uuid || '';
  const message = parsed.message;
  const events: StampableEvent[] = [];

  // --- User messages ---
  if (parsed.type === 'user') {
    const content = message.content;

    // Compact-summary entry: Claude Code writes this after /compact (appended
    // to the same JSONL) or resume-from-summary (first entry of a new JSONL).
    // isVisibleInTranscriptOnly=true means it's meant to stay hidden from UI —
    // we suppress the user-message event and emit a dedicated signal that
    // App.tsx uses to clear compactionPending and finalize the marker.
    // Also forward the summary text so the marker can be expanded inline.
    if (parsed.isCompactSummary) {
      const summaryRaw = typeof content === 'string'
        ? content
        : extractTextFromBlocks(content);
      const summary = stripSystemTags(summaryRaw);
      // The compaction's real time: its boundary's when that is later (a precomputed summary), else the summary's own.
      // An old summary read again pairs with its own old boundary, so it still never passes for a new compaction.
      const compactedAt = Math.max(recordedAt, tally.compactBoundaryAt ?? 0);
      const boundary = tally.compactBoundary;
      delete tally.compactBoundaryAt;
      delete tally.compactBoundary;
      events.push({
        type: 'compact-summary',
        sessionId,
        uuid,
        // WHY: delayed delivery/replay must not relabel when compaction occurred.
        timestamp: compactedAt || timestamp,
        data: { ...(summary ? { summary } : {}), sourceTimestamp: compactedAt, ...(boundary ? { boundary } : {}) },
      });
      return events;
    }

    // Skip system-injected content (skills, CLAUDE.md, system reminders).
    // These have isMeta: true and should never appear in the chat timeline.
    if (parsed.isMeta) {
      // The one hidden line that changes something on screen: Claude Code's notice of what became of a message
      // Claude sent to another session (deck cc-workflows-messaging A-8). It stays out of the chat; only the
      // sender's card changes, matched by msg_id (shared/peer-delivery.ts).
      const metaText = typeof content === 'string' ? content : extractTextFromBlocks(content);
      const notice = parsePeerDeliveryNotice(metaText);
      if (notice) events.push({ type: 'peer-delivery', sessionId, uuid, timestamp, data: notice });
      return events;
    }

    // Tool results are wrapped in user messages and also carry a promptId,
    // so check for tool_result blocks BEFORE the user-text branch.
    if (Array.isArray(content)) {
      const hasToolResult = content.some((b: any) => b.type === 'tool_result');
      if (hasToolResult) {
        // Edit/MultiEdit results carry a jsdiff-style `structuredPatch` array
        // at the JSONL line's top level (NOT inside message.content). Pull it
        // through so the renderer can show absolute file line numbers instead
        // of re-diffing old_string/new_string from 1.
        const structuredPatch = Array.isArray(parsed.toolUseResult?.structuredPatch)
          ? parsed.toolUseResult.structuredPatch
          : undefined;
        const backgroundTaskId = backgroundLaunchId(parsed.toolUseResult);
        const backgroundPersistent = backgroundTaskId && parsed.toolUseResult?.persistent === true ? true : undefined;
        const stoppedTaskId = stoppedTaskIdOf(parsed.toolUseResult);
        const resumed = parsed.toolUseResult?.resumedAgentId;
        const resumedTaskId = typeof resumed === 'string' && resumed ? resumed : undefined;
        for (const block of content) {
          if (block.type === 'tool_result') {
            events.push({
              type: 'tool-result',
              sessionId,
              uuid,
              timestamp,
              data: {
                toolUseId: block.tool_use_id,
                toolResult: extractToolResultContent(block.content),
                isError: block.is_error ?? false,
                recordedAt,
                ...(structuredPatch ? { structuredPatch } : {}),
                ...(backgroundTaskId ? { backgroundTaskId } : {}),
                ...(backgroundPersistent ? { backgroundPersistent } : {}),
                ...(stoppedTaskId && !block.is_error ? { stoppedTaskId } : {}),
                ...(resumedTaskId ? { resumedTaskId } : {}),
              },
            });
          }
        }
        return events;
      }
    }

    const rawUserText = typeof content === 'string' ? content : extractTextFromBlocks(content);
    // WHY (actual 2.1.300/302 mod captures): /model may omit promptId, while /compact adds
    // an ordinary-looking plugin row before its real command/summary. Neither is a new chat turn.
    const bridgeCommand = parsed.origin?.kind === 'plugin' && parsed.origin.name === 'youcoded-control-bridge' && parsed.origin.asUser !== true;
    if (bridgeCommand && /^\/compact(?:[ \t]|$)/.test(rawUserText)) return [];
    // A size picked in the Context popup is not something the user said. Typed in the terminal, it still shows as a command.
    if (bridgeCommand && (slashCommandText(rawUserText) ?? rawUserText).startsWith('/autocompact')) return [];
    const switchedTo = modelSwitchFromStdout(rawUserText);
    if (switchedTo) return [{ type: 'model-switch', sessionId, uuid, timestamp, data: { model: switchedTo } }];
    if (/^\s*<command-name>/.test(rawUserText)) {
      const command = slashCommandText(rawUserText);
      if (command) { const event = slashCommandEvent(command, sessionId, uuid, timestamp); return event ? [event] : []; }
    }

    // User-typed prompt: has a promptId and text content (not tool results)
    if (parsed.promptId) {
      const raw = rawUserText;
      // Background task end notices ride in as user lines (origin
      // 'task-notification'). Their tags strip to nothing below, which used to
      // drop them entirely — the only record that a background helper finished.
      events.push(...taskNotificationEvents(raw, sessionId, uuid, timestamp));
      const text = stripSystemTags(raw);
      if (!text) {
        // A slash command: Claude Code wraps it in command tags, which strip to nothing, so its
        // bubble never confirmed (2026-09-11 order investigation). Read as the command typed and
        // marked, so the chat starts no turn for it: many commands get no reply, which is the
        // "stuck thinking" trap described on STRIP_ENTIRELY_RE below.
        const command = slashCommandText(raw);
        if (!command) return events; // a notice, or e.g. interrupted tool use placeholders
        const event = slashCommandEvent(command, sessionId, uuid, timestamp);
        if (event) events.push(event);
        return events;
      }

      // Claude Code writes these exact strings as user messages when the user
      // presses ESC mid-turn. Emit a dedicated user-interrupt event (consumed
      // by the reducer to end the in-flight turn) instead of a user-message,
      // so the marker does not render as a user bubble. Exact-match only;
      // embedded text is treated as a normal prompt (accepted edge).
      if (text === '[Request interrupted by user]') {
        events.push({
          type: 'user-interrupt',
          sessionId,
          uuid,
          timestamp,
          data: { kind: 'plain' },
        });
        return events;
      }
      if (text === '[Request interrupted by user for tool use]') {
        events.push({
          type: 'user-interrupt',
          sessionId,
          uuid,
          timestamp,
          data: { kind: 'tool-use' },
        });
        return events;
      }

      // WHY (Destin, 2026-10-22: "claude only ever received a single wyd"): when a request stalls, Claude Code can write the SAME
      // prompt a second time — a new line with the same parent entry and the same text, which replaces the first on its own chain
      // (its terminal shows one). Read as two messages, the chat drew two bubbles. A message typed again later has a different
      // parent (the reply or the first copy), so only a re-recording is skipped.
      const parent = typeof parsed.parentUuid === 'string' ? parsed.parentUuid : '';
      if (parent && tally.promptsByParent?.get(parent) === text) return events;
      if (parent) {
        tally.promptsByParent ??= new Map();
        tally.promptsByParent.set(parent, text);
        if (tally.promptsByParent.size > 64) tally.promptsByParent.delete(tally.promptsByParent.keys().next().value as string);
      }
      events.push({
        type: 'user-message',
        sessionId,
        uuid,
        timestamp,
        // WHY (card 267): Claude Code says where a user row came from (human, composer, task-notification, peer, plugin...). Carried through
        // only when it is not 'human', so the Full Auto gate can refuse non-person rows without trusting their text.
        data: { ...queueWireData(text), ...(typeof parsed.origin?.kind === 'string' && parsed.origin.kind !== 'human' ? { originKind: parsed.origin.kind } : {}) },
      });
      return events;
    }

    return events;
  }

  // --- Assistant messages ---
  const content = message.content;
  const messageModel: string | undefined = message.model;
  // WHY (card #236): CC's own error replies ("Login expired · Please run /login") carry a
  // stable label beside the words. Passed through so the chat can offer the fix as a
  // button; the words themselves change between CC versions and are never matched.
  const apiError: string | undefined = parsed.isApiErrorMessage === true && typeof parsed.error === 'string' ? parsed.error : undefined;
  // WHY (Destin, 2026-11-23: after a PC restart, resuming a chat showed a "No response requested."
  // bubble with "Response stopped at a configured stop sequence."): when a resumed transcript ends
  // without a reply, Claude Code writes this placeholder reply itself (model `<synthetic>`, zero
  // tokens) so the next prompt can be sent. Nobody wrote it, so it is read as what it means — the
  // previous turn was cut off — and becomes the same `user-interrupt` ESC produces: no bubble, and
  // "Interrupted." lands on the last real reply (a no-op when that turn already ended). The exact
  // words are matched on purpose: on 2026-11-23, 94 of this computer's 592 `<synthetic>` lines were
  // this text, and 2 others were real-looking replies with the same shape that must stay visible.
  // If Claude Code rewords it, the line falls back to showing as before — nothing is lost.
  if (!apiError && typeof messageModel === 'string' && isPlaceholderModelId(messageModel)
    && assistantPlainText(content) === CC_RESUME_PLACEHOLDER_TEXT) {
    events.push({ type: 'user-interrupt', sessionId, uuid, timestamp, data: { kind: 'plain' } });
    return events;
  }
  // WHY (Destin, 2026-12-09: a chat running background helpers filled with "No response requested."
  // bubbles that Claude Code's own terminal never shows): the same words also arrive on lines tagged
  // with the REAL model — 29 of the 32 in that chat, 59 more across this computer — after a helper's
  // report, when there was nothing to tell the user. Claude Code's terminal hides this text whoever
  // wrote it, so the chat does too. Unlike the `<synthetic>` case above, nothing was cut off: no
  // "Interrupted." is added, and the turn-complete below still ends the turn and counts its tokens
  // (with no text, the reducer draws no row for it). Exact, whole-reply match only: one extra word,
  // a tool call or an error reply keeps the bubble.
  const isHiddenCcLabel = !apiError && assistantPlainText(content) === CC_RESUME_PLACEHOLDER_TEXT;
  if (isHiddenCcLabel) {
    // Skip the text; fall through to the usage tally and turn-complete.
  } else if (Array.isArray(content)) {
    for (const block of content) {
      switch (block.type) {
        case 'text': {
          const cleaned = stripSystemTags(block.text);
          if (!cleaned) break; // Skip blocks that were entirely system tags
          events.push({
            type: 'assistant-text',
            sessionId,
            uuid,
            timestamp,
            data: { text: cleaned, ...(messageModel ? { model: messageModel } : {}), ...(apiError ? { apiError } : {}) },
          });
          break;
        }

        case 'tool_use':
          events.push({
            type: 'tool-use',
            sessionId,
            uuid,
            timestamp,
            data: {
              toolUseId: block.id,
              toolName: block.name,
              toolInput: block.input,
            },
          });
          break;

        // Extended-thinking models write `thinking` blocks with no visible
        // text — emit a lightweight heartbeat so the renderer's attention
        // classifier knows Claude is still working and doesn't flag a
        // multi-minute reasoning pause as 'stuck'.
        case 'thinking':
          events.push({
            type: 'assistant-thinking',
            sessionId,
            uuid,
            timestamp,
            data: {},
          });
          break;

        // Skip images, etc.
        default:
          break;
      }
    }
  } else if (typeof content === 'string') {
    const cleaned = stripSystemTags(content);
    if (cleaned) {
      events.push({
        type: 'assistant-text',
        sessionId,
        uuid,
        timestamp,
        data: { text: cleaned, ...(messageModel ? { model: messageModel } : {}), ...(apiError ? { apiError } : {}) },
      });
    }
  }

  // Emit turn-complete for any definitive stop reason except tool_use
  // (tool_use means Claude is waiting for tool results, not actually done).
  // Enrich with model + usage + anthropicRequestId so the reducer can attach
  // them to the completing AssistantTurn for UI surfacing.
  // Fold THIS request into the turn's running tally. Runs for every assistant
  // line, `tool_use` ones included — those are the ~95% the old code dropped.
  //
  // inputTokens is stamped as the WHOLE prompt (uncached remainder + cache read
  // + cache creation) rather than Anthropic's raw `input_tokens`, which is only
  // the remainder. That is deliberate and load-bearing: the native runtime's
  // inputTokens is already the whole prompt, and the Claude Code statusline's
  // `context_window.total_input_tokens` is built the same way (see the comment
  // in hook-scripts/statusline.sh). Every consumer of this field — the In:
  // chip, session-totals, selectCacheReuse — therefore gets one meaning from
  // both runtimes instead of two.
  const requestUsage = message.usage;
  if (requestUsage) {
    const read = requestUsage.cache_read_input_tokens ?? 0;
    const create = requestUsage.cache_creation_input_tokens ?? 0;
    tally.inputTokens += (requestUsage.input_tokens ?? 0) + read + create;
    tally.outputTokens += requestUsage.output_tokens ?? 0;
    tally.cacheReadTokens += read;
    tally.cacheCreationTokens += create;
  }

  if (message.stop_reason && message.stop_reason !== 'tool_use') {
    // Report the WHOLE turn, then reset for the next one. `hasUsage` is checked
    // against the tally rather than this line's own `message.usage`, because a
    // final line with no usage block can still be closing a turn whose earlier
    // requests were all measured — dropping those would put us back where we
    // started, only less obviously.
    const hasUsage = tally.inputTokens > 0 || tally.outputTokens > 0
      || tally.cacheReadTokens > 0 || tally.cacheCreationTokens > 0;
    const usage = hasUsage ? { ...tally } : undefined;
    tally.inputTokens = 0; tally.outputTokens = 0;
    tally.cacheReadTokens = 0; tally.cacheCreationTokens = 0;
    events.push({
      type: 'turn-complete',
      sessionId,
      uuid,
      timestamp,
      data: {
        stopReason: message.stop_reason,
        ...(messageModel ? { model: messageModel } : {}),
        ...(parsed.requestId ? { anthropicRequestId: parsed.requestId } : {}),
        ...(usage ? { usage } : {}),
      },
    });
  }

  return events;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The placeholder reply Claude Code writes when a resumed chat's last turn got no answer (see the
 *  `user-interrupt` branch in the assistant section). */
const CC_RESUME_PLACEHOLDER_TEXT = 'No response requested.';

/** An assistant message's text when it is ONLY text (a string, or text blocks alone); null otherwise. */
function assistantPlainText(content: unknown): string | null {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content) || content.length === 0) return null;
  let text = '';
  for (const block of content) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return null;
    text += block.text;
  }
  return text.trim();
}

/**
 * The text of a queued message a person typed; '' for a queued line that must stay hidden; null for
 * any other line. Background-task notices (commandMode 'task-notification') and messages another
 * Claude Code session sent in (origin.kind 'peer') are not something the person typed. A queued
 * line with no origin at all is read as typed: all 84 measured on 2026-09-11 carried one, so this
 * only matters for a Claude Code build this was not measured on.
 */
/** WHY (2026-10-22): a message sent through the queue reached Claude Code with the queue's file lines added; the chat shows
 *  what the person typed, with the attached files as chips (`attachedFiles`), on every screen and after a reload. */
function queueWireData(text: string): { text: string; attachedFiles?: string[] } {
  const parsed = parseQueueWire(text);
  return parsed.attached.length ? { text: parsed.text, attachedFiles: parsed.attached } : { text: parsed.text };
}

function queuedPromptText(parsed: any): string | null {
  const a = parsed?.type === 'attachment' ? parsed.attachment : null;
  if (!a || a.type !== 'queued_command' || a.commandMode !== 'prompt') return null;
  if (a.origin !== undefined && a.origin?.kind !== 'human') return '';
  const raw = typeof a.prompt === 'string' ? a.prompt : extractTextFromBlocks(a.prompt);
  return stripSystemTags(raw);
}

/** The raw text of a queued background-task notice, or null for any other line. */
function queuedTaskNotificationText(parsed: any): string | null {
  const a = parsed?.type === 'attachment' ? parsed.attachment : null;
  if (!a || a.type !== 'queued_command' || a.commandMode !== 'task-notification') return null;
  return typeof a.prompt === 'string' ? a.prompt : extractTextFromBlocks(a.prompt);
}

/** The id of the background work a Claude Code tool result only LAUNCHED:
 *  an Agent's `agentId` when its status is 'async_launched' (every CC Agent
 *  call measured on 2026-09-24), a Bash command's `backgroundTaskId`, a
 *  Workflow's `taskId` (`status: 'async_launched'`, `taskType: 'local_workflow'`,
 *  no agentId — audit A5), or a Monitor's `taskId` (`{taskId, timeoutMs,
 *  persistent}` — audit C2). Without the last two those cards never started
 *  as running, so a live watcher or workflow read "done". */
function backgroundLaunchId(r: any): string | undefined {
  if (!r || typeof r !== 'object') return undefined;
  if (r.status === 'async_launched' && typeof r.agentId === 'string' && r.agentId) return r.agentId;
  if (typeof r.backgroundTaskId === 'string' && r.backgroundTaskId) return r.backgroundTaskId;
  if (r.status === 'async_launched' && typeof r.taskId === 'string' && r.taskId) return r.taskId;
  // The Monitor receipt has no status field; `timeoutMs` beside `taskId` is its signature.
  if (typeof r.taskId === 'string' && r.taskId && typeof r.timeoutMs === 'number') return r.taskId;
  return undefined;
}

/** The task a SUCCESSFUL TaskStop ended. Shape (measured): `toolUseResult
 *  {message: 'Successfully stopped task: <id> (<command>)', task_id, task_type:
 *  local_bash | local_agent | local_workflow, command}`. Any other `task_id`
 *  result (TaskOutput's, an error string) is not a stop. */
function stoppedTaskIdOf(r: any): string | undefined {
  if (!r || typeof r !== 'object') return undefined;
  if (typeof r.task_id !== 'string' || !r.task_id || typeof r.task_type !== 'string') return undefined;
  if (typeof r.message !== 'string' || !/^Successfully stopped/i.test(r.message)) return undefined;
  return r.task_id;
}

const TASK_NOTIFICATION_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;

/**
 * One 'background-task' event per <task-notification> in `raw` that reports an
 * end state. Notices without a status (a Monitor's streamed event) change no
 * card and yield nothing — except a Monitor's time-limit notice, which is its end. Shape measured on 2026-09-24 across 1,915 notices:
 * <task-id> (one, or several for an orphan summary on resume), usually a
 * <tool-use-id>, <status> completed|failed|killed|stopped, <summary>, and for
 * a helper a <result> holding its final report.
 */
function taskNotificationEvents(raw: string, sessionId: string, uuid: string, timestamp: number): StampableEvent[] {
  if (!raw || !raw.includes('<task-notification>')) return [];
  const out: StampableEvent[] = [];
  let i = 0;
  for (const m of raw.matchAll(TASK_NOTIFICATION_RE)) {
    const body = m[1];
    const status = tagText(body, 'status');
    // WHY: a Monitor that reaches its own time limit reports that ONLY as one more streamed
    // <event> with no <status> ("[Monitor expired after 15m …]" / "[Monitor timed out — …]").
    // Skipping it left the watcher reading "Watching" forever — 235 of 980 Monitors measured
    // across this machine's transcripts on 2026-11-05. It ended normally, so: completed.
    const expiry = status ? undefined : monitorExpiryText(body);
    const mapped = status === 'completed' ? 'completed'
      : status === 'failed' ? 'failed'
      : status === 'killed' || status === 'stopped' ? 'stopped'
      : expiry ? 'completed'
      : null;
    if (!mapped) continue;
    const taskIds = [...body.matchAll(/<task-id>([\s\S]*?)<\/task-id>/g)]
      .map((t) => t[1].trim())
      // Claude Code's own scan markers, not tasks (it says so in the notice).
      .filter((id) => id && !id.startsWith('__'));
    const toolUseId = tagText(body, 'tool-use-id');
    if (taskIds.length === 0 && !toolUseId) continue;
    // The report can itself contain tag-like text, so take everything up to
    // the LAST closing tag rather than the first.
    const rs = body.indexOf('<result>');
    const re = body.lastIndexOf('</result>');
    const result = rs !== -1 && re > rs ? body.slice(rs + '<result>'.length, re).trim() : undefined;
    // An expiry's own sentence says how the watcher ended; its <summary> only names it.
    const summary = expiry ?? tagText(body, 'summary');
    // A Bash command's exit code exists only inside the summary sentence.
    const exit = summary ? /exit code (-?\d+)/i.exec(summary) : null;
    out.push({
      type: 'background-task',
      sessionId,
      // Suffixed so two notices in one line stay distinct for uuid dedup.
      uuid: i === 0 ? uuid : `${uuid}:${i}`,
      timestamp,
      data: {
        ...(toolUseId ? { toolUseId } : {}),
        backgroundTask: {
          taskIds, status: mapped,
          ...(summary ? { summary } : {}),
          ...(result ? { result } : {}),
          ...(exit ? { exitCode: Number(exit[1]) } : {}),
        },
      },
    });
    i++;
  }
  return out;
}

/** The text of a Monitor's time-limit notice, or undefined. Claude Code writes it as the
 *  notice's <event>, bracketed, in two wordings (350 "expired after", 166 "timed out" measured
 *  2026-11-05). Anchored at the start so a watched program's own output that merely
 *  mentions these words is never read as the watcher ending. */
function monitorExpiryText(body: string): string | undefined {
  const ev = tagText(body, 'event');
  if (!ev || !/^\[Monitor (expired after|timed out)\b/.test(ev)) return undefined;
  return ev.replace(/^\[|\]$/g, '').trim();
}

function tagText(body: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body);
  const v = m?.[1].trim();
  return v || undefined;
}

/** "/name args" from a slash-command line, or null when the line is not one. */
function slashCommandText(raw: string): string | null {
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(raw)?.[1]?.replace(ANSI_RE, '').trim();
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1]?.replace(ANSI_RE, '').trim() ?? '';
  const command = name.startsWith('/') ? name : `/${name}`;
  return args ? `${command} ${args}` : command;
}

/** A recorded slash command as its event, or null for one the chat shows another way. WHY `/model` is
 *  dropped (2026-10-22): drawn as a user bubble it read as something said to Claude ("/model opus[1m]").
 *  Its outcome is drawn instead, from Claude Code's reply line (modelSwitchFromStdout). An argument
 *  naming no known model (a typo) stays the plain command, as before. */
function slashCommandEvent(command: string, sessionId: string, uuid: string, timestamp: number): StampableEvent | null {
  const model = /^\/model(?:[ \t]+(\S+))?\s*$/.exec(command);
  if (model && (!model[1] || claudeAliasForModelId(model[1]))) return null;
  return { type: 'user-message', sessionId, uuid, timestamp, data: { text: command, slashCommand: true } };
}

/** The model a `/model` reply line says the conversation is now on, or null. WHY the reply and not the
 *  command line: Claude Code records the command even when the switch does not happen ("Kept model as
 *  Opus 4.8" after `/model fable`, a "Switch model?" pop-up answered No: 15+ times in local transcripts,
 *  2026-10-22). Only "Set model to <name>" means it switched. The name comes bold (ANSI) or in backticks
 *  depending on the version; mapped onto the app's alias where it names one, else kept as written. */
function modelSwitchFromStdout(raw: string): string | null {
  const body = /^\s*<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(raw)?.[1];
  if (!body) return null;
  const name = /^Set model to\s+(.+?)(?:\s+and saved\b|\s+·|\n|$)/.exec(body.replace(ANSI_RE, '').replace(/`/g, '').trim())?.[1]?.trim();
  if (!name) return null;
  return claudeAliasForModelId(name) ?? name;
}

function extractTextFromBlocks(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b.type === 'text')
    .map((b: any) => b.text)
    .join('\n');
}

/**
 * Strips internal XML tags and ANSI escapes that should never appear in
 * the chat timeline. These are injected by Claude Code's harness and
 * aren't part of the assistant's actual response.
 *  - Tags stripped entirely: system-reminder, task-notification, antml_thinking,
 *    command-name, command-message, command-args,
 *    local-command-stdout, local-command-stderr
 *
 * Why local-command-stdout/stderr are stripped (not unwrapped): CC writes
 * these as dimmed (ANSI [2m) echoes of slash-command output, e.g.
 * "Compacted (ctrl+o to see full summary)" after /compact. Unwrapping them
 * surfaced the dim text as a user-typed bubble AND tripped the
 * TRANSCRIPT_USER_MESSAGE "no pending match" path, which set isThinking: true
 * with no transcript turn to ever clear it — leaving chat permanently stuck
 * in "thinking" after every compaction. The chat is the canonical
 * conversation; the terminal pane already shows raw CC output for users who
 * want to see slash-command stdout.
 */
const STRIP_ENTIRELY_RE = /<(task-notification|system-reminder|antml_thinking|command-name|command-message|command-args|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g;
const ANSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;

function stripSystemTags(text: string): string {
  return text
    .replace(STRIP_ENTIRELY_RE, '')
    .replace(ANSI_RE, '')
    .trim();
}

function extractToolResultContent(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('\n');
  }
  return String(content ?? '');
}

// ---------------------------------------------------------------------------
// TranscriptWatcher
// ---------------------------------------------------------------------------

// Dedup window: retain at least this many recent UUIDs. Actual retention
// ranges from DEDUP_CAP to 2*DEDUP_CAP due to two-Set rotation. Slightly
// wider than the old exact-500 prune, strictly safer for dedup correctness.
const DEDUP_CAP = 500;

// WHY (2026-09-10): a /compact rewrite, a paste of a huge tool result, or a
// transcript that grew while the app was suspended arrives as ONE delta.
// Buffer.alloc(delta) + one decode + one synchronous parse loop over the whole
// thing is a single long task on the main thread. Cap each read; the
// serialized runner below loops immediately until the file is drained, and
// every await in between lets timers and IPC run.
const MAX_TAIL_READ_BYTES = 1024 * 1024;

interface WatchedSession {
  desktopSessionId: string;
  claudeSessionId: string;
  cwd: string;
  jsonlPath: string;
  offset: number;
  // The byte the tailer STARTED at (perf cycle 2). The first history page reads
  // up to exactly this byte, so page and live stream can never overlap.
  startOffset: number;
  // Carry-over of an incomplete trailing line between reads, kept as BYTES.
  // A decoded-string carry corrupts multi-byte UTF-8 chars split across a
  // read boundary (each half decodes to U+FFFD independently) — bytes stitch
  // back losslessly.
  partialBytes: Buffer;
  // Serialization guard: only one readNewLines runs per session at a time.
  // Overlapping invocations (fs.watch bursts + global poll + manual triggers)
  // used to read the same byte range twice — double-emitting events — and
  // could corrupt the carry buffer via stale offsets. See readNewLines.
  reading: boolean;
  rerunQueued: boolean;
  // Perf: rotating two-Set dedup. `has` checks both; `add` writes to recent.
  // When recent exceeds DEDUP_CAP, we rotate (discard old, promote recent to
  // old, start a fresh recent). Replaces the old "build an array, slice it,
  // rebuild the Set" prune which was O(DEDUP_CAP) per prune event.
  // Running token tally for the turn currently in flight. Lives HERE and not in
  // readNewLinesOnce because a single turn's requests routinely arrive across
  // many reads — a per-read tally would reset mid-turn and undercount again.
  turnUsage: TurnUsageTally;
  seenUuidsRecent: Set<string>;
  seenUuidsOld: Set<string>;
  watcher: fs.FSWatcher | null;
  // Whether this session still needs the global poll: true until fs.watch is
  // attached; after that only on Windows and after a watcher error (see
  // attachFsWatch). A single class-level timer iterates all sessions rather
  // than each session owning its own setInterval, and stops when none needs it.
  needsPoll: boolean;
  subagentIndex: SubagentIndex;
  subagentWatcher: SubagentWatcher;
  /** Follows this conversation's running workflows (deck cc-workflows-messaging A-4); idle with none running. */
  workflowWatcher: WorkflowWatcher;
}

/**
 * Watches Claude Code JSONL transcript files and emits structured events.
 *
 * @param claudeConfigDir  Override for `~/.claude` — used in tests to
 *                         point at a temp directory instead of the real home.
 */
export class TranscriptWatcher extends EventEmitter {
  private sessions = new Map<string, WatchedSession>();
  private claudeConfigDir: string;
  // One global poll timer shared across sessions. Previously each session owned
  // its own setInterval, which meant N sessions → N independent timer ticks +
  // N fs.stat calls per second. The global timer ticks at pollIntervalMs and
  // iterates the sessions map, skipping any that don't need polling — and it
  // exists only while at least one does (see ensureGlobalPoll / attachFsWatch).
  private globalPollTimer: ReturnType<typeof setInterval> | null = null;
  private pollIntervalMs: number;

  constructor(claudeConfigDir?: string, pollIntervalMs = 2000) {
    super();
    this.claudeConfigDir = claudeConfigDir || path.join(os.homedir(), '.claude', 'projects');
    this.pollIntervalMs = pollIntervalMs;
  }

  /**
   * Start watching the transcript for a session.
   */
  startWatching(desktopSessionId: string, claudeSessionId: string, cwd: string, transcriptPath?: string): void {
    if (this.sessions.has(desktopSessionId)) {
      this.stopWatching(desktopSessionId);
    }

    // Prefer CC's own transcript_path from the hook payload: no
    // character class to get wrong, no cap branch, no drift when CC changes its
    // encoding. The slug mirror below is the FALLBACK only (hook payload absent),
    // and the subagents dir always rides the transcript's parent.
    const jsonlPath = transcriptPath
      || path.join(this.claudeConfigDir, ccProjectSlug(cwd), `${claudeSessionId}.jsonl`);
    const subagentsDir = path.join(path.dirname(jsonlPath), claudeSessionId, 'subagents');

    const subagentIndex = new SubagentIndex();
    const subagentWatcher = new SubagentWatcher({
      sessionId: desktopSessionId,
      subagentsDir,
      index: subagentIndex,
      emit: (event) => this.emit('transcript-event', event),
    });

    // Perf (cycle 2): start at the END of an already-existing file. History is
    // delivered by the page reader (transcript-page.ts); the tailer carries only
    // genuinely new lines. This removes the whole-file re-read + re-emit that ran
    // on every resume and re-dock. A brand-new session's file does not exist yet
    // -> 0, exactly as before.
    let startOffset = 0;
    try { startOffset = fs.statSync(jsonlPath).size; } catch { startOffset = 0; }

    // Emitted as its own event, not a transcript event: progress is a live fact (session-live.ts workflow), never history.
    const workflowWatcher = new WorkflowWatcher({
      subagentsDir,
      emit: (toolUseId, progress) => this.emit('workflow-progress', desktopSessionId, toolUseId, progress),
    });

    const session: WatchedSession = {
      desktopSessionId, claudeSessionId, cwd, jsonlPath,
      offset: startOffset,
      startOffset,
      partialBytes: Buffer.alloc(0),
      reading: false,
      rerunQueued: false,
      turnUsage: emptyTurnUsageTally(),
      seenUuidsRecent: new Set(),
      seenUuidsOld: new Set(),
      watcher: null,
      needsPoll: true,
      subagentIndex,
      subagentWatcher,
      workflowWatcher,
    };
    this.sessions.set(desktopSessionId, session);

    subagentWatcher.start();

    // Try to start an fs.watch; fall back to the global poll if the file
    // doesn't exist yet. attachFsWatch decides whether the poll stays on as a
    // safety net once the watch is attached (Windows only).
    if (fs.existsSync(jsonlPath)) {
      void this.readNewLines(session);
      this.attachFsWatch(session);
    }
    this.ensureGlobalPoll();
  }

  /** Test-only: is the shared safety-net poll timer running right now? */
  isPolling(): boolean {
    return this.globalPollTimer !== null;
  }

  /**
   * The byte offset the live tailer started at for this session — the END
   * boundary the first history page reads up to, so the page and the live
   * stream never overlap. 0 for a session whose file did not exist yet.
   */
  getStartOffset(desktopSessionId: string): number {
    return this.sessions.get(desktopSessionId)?.startOffset ?? 0;
  }

  /**
   * Everything the paged-history reader (transcript-page.ts) needs for a
   * session, or null when the session isn't watched. Returned as data rather
   * than exposing the sessions map — and read from HERE rather than importing
   * the reader, which would make transcript-watcher <-> transcript-page a
   * circular import (the reader needs parseTranscriptLine).
   */
  pageSourceFor(desktopSessionId: string): { jsonlPath: string; subagentsDir: string; startOffset: number; cwd: string } | null {
    const session = this.sessions.get(desktopSessionId);
    if (!session) return null;
    return {
      jsonlPath: session.jsonlPath,
      cwd: session.cwd, // hook's post-realpath cwd, paired to this exact watched file
      subagentsDir: path.join(path.dirname(session.jsonlPath), session.claudeSessionId, 'subagents'),
      startOffset: session.startOffset,
    };
  }

  /**
   * Stop watching a specific session.
   */
  stopWatching(desktopSessionId: string): void {
    const session = this.sessions.get(desktopSessionId);
    if (!session) return;
    this.cleanupSession(session);
    this.sessions.delete(desktopSessionId);
    this.stopGlobalPollIfIdle();
  }

  /**
   * Stop all watchers.
   */
  stopAll(): void {
    for (const session of this.sessions.values()) {
      this.cleanupSession(session);
    }
    this.sessions.clear();
    this.stopGlobalPollIfIdle();
  }

  /**
   * Manually trigger a read for a session — useful in tests and as a
   * fallback when fs.watch misses a notification.
   */
  readNewLinesForSession(desktopSessionId: string): void {
    const session = this.sessions.get(desktopSessionId);
    if (session) {
      void this.readNewLines(session);
    }
  }

  // (getHistory — a whole-transcript sync read + replay — was removed
  // 2026-09-24, blocking-call batch B1. Its only caller was the
  // TRANSCRIPT_REPLAY handler, which no renderer or Android build sends any
  // more: history is paged by readTranscriptPage, and an ownership handoff uses
  // SESSION_REPLAY_LIVE_STATE + TRANSCRIPT_PAGE.)

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private attachFsWatch(session: WatchedSession): void {
    try {
      session.watcher = fs.watch(session.jsonlPath, (eventType) => {
        // WHY re-attach on 'rename' (review of audit W7): the watch is on the
        // file's inode. A rename-replace of the JSONL (an atomic rewrite, or
        // macOS FSEvents reporting one) leaves the watch on the OLD inode and
        // silent forever — and the safety-net poll that used to recover it no
        // longer runs off Windows. Re-watching by path picks up the new file,
        // with a reconcile read; if it cannot be watched yet, the poll returns.
        if (eventType === 'rename') { this.reattachFsWatch(session); return; }
        void this.readNewLines(session);
      });
      session.watcher.on('error', () => {
        // If the watcher errors, fall back to the global poll.
        if (session.watcher) {
          session.watcher.close();
          session.watcher = null;
        }
        session.needsPoll = true;
        this.ensureGlobalPoll();
      });
      // WHY the poll stops here off Windows (2026-09-16 audit W7): it ran every
      // 2 s for every open session on every platform as a "safety net", but the
      // only platform that drops fs.watch notifications after the watch is
      // armed is Windows (ReadDirectoryChangesW overflow). Linux inotify and
      // macOS FSEvents deliver once armed, so there the poll was ~520k no-op
      // stats a day for six sessions. Residual: a transcript on a network
      // filesystem under ~/.claude gets no inotify events; a watcher error
      // (above) still re-arms the poll, but a silent no-event mount does not.
      session.needsPoll = process.platform === 'win32';
      // One reconcile read at attach time: a line written between the last
      // read and the watch arming would otherwise wait for the next write.
      void this.readNewLines(session);
    } catch {
      // fs.watch can throw on some platforms — global poll will cover it.
      session.needsPoll = true;
      this.ensureGlobalPoll();
    }
  }

  private reattachFsWatch(session: WatchedSession): void {
    if (session.watcher) {
      session.watcher.close();
      session.watcher = null;
    }
    if (this.sessions.get(session.desktopSessionId) !== session) return; // stopped meanwhile
    this.attachFsWatch(session);
  }

  /**
   * Start the class-level poll timer if any session needs it and it isn't
   * already running. Runs every pollIntervalMs, iterating the sessions that
   * still need polling, and stops itself once none does (a session whose
   * watch attached, off Windows). Replaces the prior per-session setInterval
   * (N timers → 1 timer → 0 timers while every watch is healthy).
   */
  private ensureGlobalPoll(): void {
    if (this.globalPollTimer) return;
    if (![...this.sessions.values()].some((s) => s.needsPoll)) return;
    this.globalPollTimer = setInterval(() => {
      let stillNeeded = false;
      for (const session of this.sessions.values()) {
        if (!session.needsPoll) continue;
        // No existsSync here (2026-09-16 C5): it was one synchronous stat per
        // open session every 2 s, forever, and readNewLinesOnce already stats
        // asynchronously and returns when the file is not there yet.
        void this.readNewLines(session);
        // If fs.watch isn't attached yet, upgrade from poll-only to watch(+poll on Windows).
        if (!session.watcher) {
          this.attachFsWatch(session);
        }
        if (session.needsPoll) stillNeeded = true;
      }
      if (!stillNeeded && this.globalPollTimer) {
        clearInterval(this.globalPollTimer);
        this.globalPollTimer = null;
      }
    }, this.pollIntervalMs);
  }

  /**
   * Stop the global poll when no sessions remain. Important so tests and the
   * normal stopAll() path don't leak a timer into Node's event loop.
   */
  private stopGlobalPollIfIdle(): void {
    if (this.sessions.size === 0 && this.globalPollTimer) {
      clearInterval(this.globalPollTimer);
      this.globalPollTimer = null;
    }
  }

  /** A new watcher now runs under this desktop id (/clear), so this one's read must not emit into it. A chat
   *  that merely ended is not superseded: a read in flight still delivers its last lines. */
  private superseded(session: WatchedSession): boolean {
    const current = this.sessions.get(session.desktopSessionId);
    return !!current && current !== session;
  }

  private cleanupSession(session: WatchedSession): void {
    if (session.watcher) {
      session.watcher.close();
      session.watcher = null;
    }
    session.needsPoll = false;
    session.subagentWatcher.stop();
    session.workflowWatcher.stop();
  }

  /**
   * Serialized entry point: one read runs per session at a time; any trigger
   * arriving mid-read (fs.watch fires multiple events per write on Windows,
   * the global poll and manual triggers overlap them) coalesces into a single
   * rerun. Without this, two overlapping invocations both computed
   * bytesToRead from the same stale offset — double-emitting every event in
   * the range — and worse: the read POSITION argument was re-evaluated after
   * the first invocation advanced the offset, so the second read could come
   * back short/empty while its zero-filled buffer was still decoded, wedging
   * NUL bytes into the partial-line carry and silently dropping the next
   * message at JSON.parse. (Root cause of "rare missing Claude message".)
   */
  private async readNewLines(session: WatchedSession): Promise<void> {
    if (session.reading) {
      session.rerunQueued = true;
      return;
    }
    session.reading = true;
    try {
      do {
        session.rerunQueued = false;
        await this.readNewLinesOnce(session);
      } while (session.rerunQueued);
    } catch (err) {
      // Never reject: all four call sites are fire-and-forget (fs.watch
      // callback, poll timer, startWatching, manual trigger), and the process
      // has no unhandledRejection handler — an EIO out of handle.read would
      // otherwise take down the main process under Node's default
      // --unhandled-rejections=throw. `reading` is cleared in the finally
      // below, so the next poll tick retries from the same offset.
      // eslint-disable-next-line no-console
      console.error('[TranscriptWatcher] read failed for', session.jsonlPath, err);
    } finally {
      session.reading = false;
    }
  }

  private async readNewLinesOnce(session: WatchedSession): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(session.jsonlPath);
    } catch {
      return; // File doesn't exist (yet)
    }
    if (this.superseded(session)) return;

    const fileSize = stat.size;

    // /clear truncates the JSONL. /compact rewrites it with a summary.
    // In either case, if it shrank below our offset we reset to 0 so subsequent
    // writes are read correctly. Without this, we'd silently skip every new
    // event until the new writes pass the old offset.
    // Also resets the partial-line buffer so a split UTF-8 sequence from
    // before the truncation doesn't corrupt the new content.
    if (fileSize < session.offset) {
      session.offset = 0;
      session.partialBytes = Buffer.alloc(0);
      // Don't return — fall through and read from offset 0 if the file has content now
    }
    if (fileSize <= session.offset) return; // No new data

    const remaining = fileSize - session.offset;
    const bytesToRead = Math.min(remaining, MAX_TAIL_READ_BYTES);
    const buffer = Buffer.alloc(bytesToRead);

    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(session.jsonlPath, 'r');
    } catch {
      return;
    }

    let bytesRead = 0;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, bytesToRead, session.offset));
    } finally {
      await handle.close();
    }
    if (this.superseded(session)) return;

    // Advance by what was ACTUALLY read, and never decode past it — a short
    // read must not stamp zero-fill from the untouched buffer tail into the
    // stream (the remainder is picked up by the next invocation).
    session.offset += bytesRead;
    if (bytesRead === 0) return;

    // Ask the serialized runner (readNewLines' do…while) for another pass only
    // when this pass made progress AND bytes remain past it (a capped or short
    // read). WHY only here, after a successful non-zero read: a failed open or
    // a 0-byte read makes no progress, so an immediate rerun would just repeat
    // the same stat+open as fast as the thread pool allows for as long as the
    // error lasts (EMFILE, or a Windows sharing violation during an antivirus
    // scan) — starving the 4 libuv threads that lease writes, transcript copies
    // and other reads share. Those failures wait for the next watch event or
    // poll tick instead, as they always did. Set BEFORE the "no complete line
    // yet" return below, because a capped read may end mid-line; the do…while
    // clears rerunQueued before each call, so a flag raised here is still
    // standing when the loop checks it after this pass returns.
    if (bytesRead < remaining) session.rerunQueued = true;

    // Stitch the byte carry-over BEFORE decoding so a multi-byte UTF-8 char
    // split across reads reassembles losslessly (decoding the halves
    // separately yields permanent U+FFFD replacement chars).
    const fresh = buffer.subarray(0, bytesRead);
    const combined = session.partialBytes.length
      ? Buffer.concat([session.partialBytes, fresh])
      : fresh;
    const lastNewline = combined.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      // No complete line yet — keep carrying bytes. Buffer.from copies so we
      // don't retain a view into the (potentially large) read buffer.
      session.partialBytes = Buffer.from(combined);
      return;
    }
    session.partialBytes = Buffer.from(combined.subarray(lastNewline + 1));

    const text = combined.subarray(0, lastNewline).toString('utf8');
    const chunks = text.split('\n');

    for (const chunk of chunks) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;

      const events = parseTranscriptLine(trimmed, session.desktopSessionId, session.turnUsage);
      if (events.length === 0) continue;

      // Deduplicate by uuid — Claude writes incremental updates with the
      // same uuid as the assistant message grows. For repeated UUIDs:
      //
      // - assistant-text: SKIP (would create duplicate text segments;
      //   the first write's text is already in the timeline)
      // - tool-use: EMIT (may be new; reducer Map.set deduplicates by
      //   toolUseId so re-emitting an existing one is harmless)
      // - tool-result: EMIT (reducer Map.set deduplicates by toolUseId)
      // - turn-complete: EMIT (only appears on the final write;
      //   critical for clearing the "thinking" state)
      // - user-message: EMIT. NOTE: the reducer's dedup is the pending-flag
      //   scheme — a re-emit with no pending match APPENDS a duplicate
      //   bubble. Re-emitting is only safe because CC doesn't rewrite user
      //   lines in practice, and serialized reads (readNewLines) guarantee
      //   the same byte range is never read twice. Don't rely on the reducer
      //   to absorb duplicate user-message emits.
      const lineUuid = events[0].uuid;
      const isRepeat =
        !!lineUuid && (session.seenUuidsRecent.has(lineUuid) || session.seenUuidsOld.has(lineUuid));
      if (lineUuid) {
        session.seenUuidsRecent.add(lineUuid);
        // Rotate instead of rebuild when the recent set fills. Old set is
        // discarded, recent promotes to old, a fresh recent is allocated.
        // Effective dedup window is [DEDUP_CAP, 2*DEDUP_CAP] UUIDs — strictly
        // >= the old exact-500 window, so no missed dedups.
        if (session.seenUuidsRecent.size > DEDUP_CAP) {
          session.seenUuidsOld = session.seenUuidsRecent;
          session.seenUuidsRecent = new Set();
        }
      }

      for (const event of events) {
        if (isRepeat && event.type === 'assistant-text') continue;
        // Isolate each emit: a throwing listener must NOT abort the batch.
        // session.offset has already advanced — if a throw skipped remaining
        // chunks, they'd be permanently stranded (next readNewLines reads
        // from the advanced offset forward). This is the root cause of the
        // "rare missing Claude message" symptom we investigated.
        //
        // Emit the parent event first so reducer subscribers create the
        // parent Agent ToolCallState before any buffered subagent events
        // flush into it — otherwise subagent events for a brand-new parent
        // arrive before the parent and get silently dropped by
        // applySubagentEvent.
        try {
          this.emit('transcript-event', event);
        } catch (err) {
          // Surface to the process's unhandled-exception path without
          // breaking the loop. console.error preserves stack; the main
          // process logs it alongside other diagnostics.
          // eslint-disable-next-line no-console
          console.error('[TranscriptWatcher] listener threw for', event.type, err);
        }
        if (event.type === 'tool-use' && event.data.toolName === 'Agent') {
          const description = (event.data.toolInput?.description as string) || '';
          const subagentType = (event.data.toolInput?.subagent_type as string) || '';
          session.subagentIndex.recordParentAgentToolUse(
            event.data.toolUseId!, description, subagentType,
          );
          session.subagentWatcher.flushAllPending();
          // Event-driven kick: a subagent just started, so its JSONL is about
          // to appear — discover it now instead of waiting for the slow
          // safety-net dir poll.
          session.subagentWatcher.kickScan();
        }
        if (event.type === 'tool-result' && event.data.toolUseId && !event.data.backgroundTaskId) {
          // If this result completes a parent Agent tool call, that subagent
          // is done writing — final read, then release its own watch + poll
          // (fire-and-forget; no-op for non-Agent toolUseIds). A late write
          // still arrives through the subagents directory watch.
          // NOT for a background launch (2026-09-24): that result lands the
          // moment the helper STARTS, so settling there dropped the watch of
          // every helper still working — on Windows its activity then arrived
          // only on the 5 s safety-net poll. Its end notice settles it instead.
          void session.subagentWatcher.settleByParent(event.data.toolUseId);
        }
        if (event.type === 'background-task' && event.data.toolUseId) {
          void session.subagentWatcher.settleByParent(event.data.toolUseId);
          session.workflowWatcher.end(event.data.toolUseId);
        }
        // A Workflow launch receipt names its run folder: follow it while it runs. The watcher refuses any folder
        // outside this conversation's own workflows.
        if (event.type === 'tool-result' && event.data.toolUseId && event.data.backgroundTaskId && !event.data.parentAgentToolUseId) {
          const runDir = workflowRunDirOf(event.data.toolResult ?? '');
          if (runDir) session.workflowWatcher.track(event.data.toolUseId, runDir);
        }
      }
    }
  }
}
