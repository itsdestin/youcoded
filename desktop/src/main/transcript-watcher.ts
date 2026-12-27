import { parsePeerDeliveryNotice } from '../shared/peer-delivery';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import os from 'os';
import { EventEmitter } from 'events';
import { StampableEvent } from '../shared/types';
import type { CompactBoundary } from '../shared/transcript-event-types';
import type { TranscriptEvent } from '../shared/types';
import { SubagentIndex } from './subagent-index';
import { SubagentWatcher } from './subagent-watcher';
import { WorkflowWatcher, workflowRunDirOf } from './workflow-watcher';
import { ccProjectSlug } from './slug-encoding';
import { parseQueueWire } from '../shared/claude-queue-wire';
import { claudeAliasForModelId, isPlaceholderModelId } from '../shared/model-ids';

// ---------------------------------------------------------------------------
// parseTranscriptLine
// ---------------------------------------------------------------------------

/** Running token tally for the turn being parsed. A turn is many API requests, so usage must be summed, as
 *  native-session-host.ts does. Claude Code writes one line per content block of a request's reply, each repeating that
 *  request's whole usage, so only a new `message.id` is added. Subagents write to their own files. */
export interface TurnUsageTally {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** The request last added. Kept across turns: one reply's lines can sit either side of a turn's end. */
  lastMessageId?: string;
  /** A thinking-only 'end_turn' line was read and the line that finishes the reply has not arrived yet. */
  waitingEnd?: ReplyEnd;
  /** Typed prompts already read, by the entry they follow (parentUuid → text): see the re-recorded prompt check below. */
  promptsByParent?: Map<string, string>;
  /** When the latest compaction boundary line was written, until the summary after it is read: see the compact-summary branch. */
  compactBoundaryAt?: number;
  /** What that boundary line says about the compaction: who started it and how many tokens it held before and after. */
  compactBoundary?: CompactBoundary;
}

/** What a turn-complete needs from the line that ended the reply. */
interface ReplyEnd { stopReason: string; model?: string; requestId?: string }

/** The turn-complete for a finished reply: reports the tally and resets it. `hasUsage` reads the tally, not the
 *  closing line: a final line without usage still closes measured requests. */
function turnComplete(end: ReplyEnd, tally: TurnUsageTally, sessionId: string, uuid: string, timestamp: number): StampableEvent {
  const hasUsage = tally.inputTokens > 0 || tally.outputTokens > 0
    || tally.cacheReadTokens > 0 || tally.cacheCreationTokens > 0;
  const usage = hasUsage ? {
    inputTokens: tally.inputTokens, outputTokens: tally.outputTokens,
    cacheReadTokens: tally.cacheReadTokens, cacheCreationTokens: tally.cacheCreationTokens,
  } : undefined;
  tally.inputTokens = 0; tally.outputTokens = 0;
  tally.cacheReadTokens = 0; tally.cacheCreationTokens = 0;
  delete tally.waitingEnd;
  return {
    type: 'turn-complete',
    sessionId,
    uuid,
    timestamp,
    data: {
      stopReason: end.stopReason,
      ...(end.model ? { model: end.model } : {}),
      ...(end.requestId ? { anthropicRequestId: end.requestId } : {}),
      ...(usage ? { usage } : {}),
    },
  };
}

export function emptyTurnUsageTally(): TurnUsageTally {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
}

/**
 * Parses a single JSONL line from a Claude Code transcript file.
 * Returns zero or more TranscriptEvents.
 *
 * `tally` is the caller's per-session accumulator: each assistant line's usage is added, and a turn-complete
 * reports and resets it. Omitted (unit tests), usage is one request's.
 *
 * `stamp: 'recorded'` (history pages) uses the line's own time. The live tailer keeps 'read': its stamps are
 * compared with the host's clock (session-live's prompt-dismiss, session-record's progress fence).
 */
export function parseTranscriptLine(
  line: string,
  sessionId: string,
  tally: TurnUsageTally = emptyTurnUsageTally(),
  stamp: 'read' | 'recorded' = 'read',
// StampableEvent: only types SubagentWatcher can stamp, so a wrong-shaped payload fails the build.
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

  // Some task notices are written ONLY as a `queue-operation` enqueue line; skipping it leaves the card spinning.
  // Applying a notice twice is harmless, so no cross-line dedup. The line has no uuid; its time is its identity.
  if (parsed?.type === 'queue-operation' && parsed.operation === 'enqueue' && typeof parsed.content === 'string') {
    return taskNotificationEvents(parsed.content, sessionId, `queue:${parsed.timestamp ?? ''}`, timestamp);
  }

  // A message typed, or a task's end notice arriving, while Claude is mid-turn is recorded ONLY as a
  // queued_command attachment: no user line follows it.
  const queuedNotice = queuedTaskNotificationText(parsed);
  if (queuedNotice !== null) {
    return taskNotificationEvents(queuedNotice, sessionId, parsed.uuid || '', timestamp);
  }

  const queuedText = queuedPromptText(parsed);
  if (queuedText !== null) {
    if (!queuedText) return [];
    return [{ type: 'user-message', sessionId, uuid: parsed.uuid || '', timestamp, data: queueWireData(queuedText) }];
  }

  // Claude Code precomputes summaries, so a summary line's time can be hours early; the boundary line before it has the real
  // time (session-live prepareTranscript needs it). Not matched by parentUuid: attachment lines often sit between them.
  if (parsed?.type === 'system' && parsed.subtype === 'compact_boundary') {
    if (recordedAt) tally.compactBoundaryAt = recordedAt;
    // The trigger is Claude Code's own word that a compaction happened. A typed /compact beside the summary is not proof:
    // automatic ones have none, and the command can be written after its summary.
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

    // Written after /compact or resume-from-summary and hidden from the chat: emitted as its own signal, not a user message.
    if (parsed.isCompactSummary) {
      const summaryRaw = typeof content === 'string'
        ? content
        : extractTextFromBlocks(content);
      const summary = stripSystemTags(summaryRaw);
      // The boundary's time when later (precomputed summary). A re-read old summary pairs with its own old boundary.
      const compactedAt = Math.max(recordedAt, tally.compactBoundaryAt ?? 0);
      const boundary = tally.compactBoundary;
      delete tally.compactBoundaryAt;
      delete tally.compactBoundary;
      events.push({
        type: 'compact-summary',
        sessionId,
        uuid,
        // Delayed delivery or replay must not relabel when compaction occurred.
        timestamp: compactedAt || timestamp,
        data: { ...(summary ? { summary } : {}), sourceTimestamp: compactedAt, ...(boundary ? { boundary } : {}) },
      });
      return events;
    }

    // isMeta lines are system-injected and never shown.
    if (parsed.isMeta) {
      // Except a peer-delivery notice: it updates the sender's card, matched by msg_id (shared/peer-delivery.ts).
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
        // Edit results carry `structuredPatch` at the line's top level (not in message.content): real file line numbers.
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
    // Claude Code 2.1.300+: /model may omit promptId, and /compact adds an ordinary-looking plugin row first. Neither is a turn.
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
      // Background task end notices ride in as user lines, and their tags strip to nothing below: read them first.
      events.push(...taskNotificationEvents(raw, sessionId, uuid, timestamp));
      const text = stripSystemTags(raw);
      if (!text) {
        // A slash command's tags strip to nothing. Emit it marked so it confirms the bubble but starts no turn:
        // many commands get no reply.
        const command = slashCommandText(raw);
        if (!command) return events; // a notice, or e.g. interrupted tool use placeholders
        const event = slashCommandEvent(command, sessionId, uuid, timestamp);
        if (event) events.push(event);
        return events;
      }

      // Claude Code writes these exact strings as user messages on ESC: they end the turn, not draw a bubble.
      // Exact match only; embedded text is a normal prompt.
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

      // When a request stalls, Claude Code can write the SAME prompt twice (same parent, same text): skip the second.
      // A message typed again later has a different parent.
      const parent = typeof parsed.parentUuid === 'string' ? parsed.parentUuid : '';
      if (parent && tally.promptsByParent?.get(parent) === text) return events;
      delete tally.waitingEnd; // a new prompt: a later placeholder is about this one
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
        // Claude Code's origin, carried when not 'human': the Full Auto gate refuses non-person rows without trusting their text.
        data: { ...queueWireData(text), ...(typeof parsed.origin?.kind === 'string' && parsed.origin.kind !== 'human' ? { originKind: parsed.origin.kind } : {}) },
      });
      return events;
    }

    return events;
  }

  // --- Assistant messages ---
  const content = message.content;
  const messageModel: string | undefined = message.model;
  // Claude Code's error replies carry a stable label, so the chat can offer a fix button. Their words are never matched.
  const apiError: string | undefined = parsed.isApiErrorMessage === true && typeof parsed.error === 'string' ? parsed.error : undefined;
  // Resuming a transcript with no reply, Claude Code writes this `<synthetic>` placeholder: the turn was cut off, so it
  // becomes a `user-interrupt`. Exact words only: other `<synthetic>` lines are real replies.
  if (!apiError && typeof messageModel === 'string' && isPlaceholderModelId(messageModel)
    && assistantPlainText(content) === CC_RESUME_PLACEHOLDER_TEXT) {
    // It also closes a reply that was only thinking: that turn finished, it was not cut off.
    if (tally.waitingEnd) return [turnComplete(tally.waitingEnd, tally, sessionId, uuid, timestamp)];
    events.push({ type: 'user-interrupt', sessionId, uuid, timestamp, data: { kind: 'plain' } });
    return events;
  }
  // The same words also come from the real model when there is nothing to say; Claude Code's terminal hides them.
  // Nothing was cut off: the turn-complete below still ends the turn and counts tokens. Exact whole-reply match only.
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

        // Thinking blocks have no visible text: a heartbeat stops a long reasoning pause being flagged 'stuck'.
        case 'thinking':
          events.push({
            type: 'assistant-thinking',
            sessionId,
            uuid,
            timestamp,
            data: {},
          });
          break;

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

  // Every request adds to the turn's tally, `tool_use` ones included.
  // inputTokens is the WHOLE prompt (remainder + cache read + cache creation), matching the native runtime and
  // hook-scripts/statusline.sh.
  const requestUsage = message.usage;
  if (requestUsage && (!message.id || message.id !== tally.lastMessageId)) {
    tally.lastMessageId = message.id;
    const read = requestUsage.cache_read_input_tokens ?? 0;
    const create = requestUsage.cache_creation_input_tokens ?? 0;
    tally.inputTokens += (requestUsage.input_tokens ?? 0) + read + create;
    tally.outputTokens += requestUsage.output_tokens ?? 0;
    tally.cacheReadTokens += read;
    tally.cacheCreationTokens += create;
  }

  // A finished reply is written as its hidden thinking line and then its text line, both saying 'end_turn': only the
  // second ends the turn, or the answer lands in a bubble of its own and the reply counts twice. A reply with nothing
  // to say has no text line: the `<synthetic>` placeholder above closes it.
  const onlyThinking = message.stop_reason === 'end_turn' && Array.isArray(content) && content.length > 0
    && content.every((block: any) => block?.type === 'thinking' || block?.type === 'redacted_thinking');

  // Never on tool_use: the turn goes on.
  if (message.stop_reason && message.stop_reason !== 'tool_use') {
    const end: ReplyEnd = {
      stopReason: message.stop_reason,
      ...(messageModel ? { model: messageModel } : {}),
      ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
    };
    if (onlyThinking) tally.waitingEnd = end;
    else events.push(turnComplete(end, tally, sessionId, uuid, timestamp));
  }

  return events;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The placeholder reply Claude Code writes when a resumed chat's last turn got no answer. */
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

/** A queued message carries the queue's file lines: show what was typed, with the files as chips. */
function queueWireData(text: string): { text: string; attachedFiles?: string[] } {
  const parsed = parseQueueWire(text);
  return parsed.attached.length ? { text: parsed.text, attachedFiles: parsed.attached } : { text: parsed.text };
}

/** The text of a queued message a person typed; '' for a queued line that must stay hidden (another session's);
 *  null for any other line. No origin at all reads as typed. */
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

/** The id of background work a tool result only LAUNCHED: an Agent's `agentId` or a Workflow's `taskId`
 *  ('async_launched'), a Bash `backgroundTaskId`, or a Monitor's `taskId`. */
function backgroundLaunchId(r: any): string | undefined {
  if (!r || typeof r !== 'object') return undefined;
  if (r.status === 'async_launched' && typeof r.agentId === 'string' && r.agentId) return r.agentId;
  if (typeof r.backgroundTaskId === 'string' && r.backgroundTaskId) return r.backgroundTaskId;
  if (r.status === 'async_launched' && typeof r.taskId === 'string' && r.taskId) return r.taskId;
  // The Monitor receipt has no status field; `timeoutMs` beside `taskId` is its signature.
  if (typeof r.taskId === 'string' && r.taskId && typeof r.timeoutMs === 'number') return r.taskId;
  return undefined;
}

/** The task a SUCCESSFUL TaskStop ended: `{message: 'Successfully stopped task: …', task_id, task_type}`.
 *  Any other `task_id` result (TaskOutput's, an error) is not a stop. */
function stoppedTaskIdOf(r: any): string | undefined {
  if (!r || typeof r !== 'object') return undefined;
  if (typeof r.task_id !== 'string' || !r.task_id || typeof r.task_type !== 'string') return undefined;
  if (typeof r.message !== 'string' || !/^Successfully stopped/i.test(r.message)) return undefined;
  return r.task_id;
}

const TASK_NOTIFICATION_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;

/**
 * One 'background-task' event per <task-notification> in `raw` that reports an end state (a status, or a
 * Monitor's time-limit notice). There can be several <task-id>s; <result> holds a helper's report.
 */
function taskNotificationEvents(raw: string, sessionId: string, uuid: string, timestamp: number): StampableEvent[] {
  if (!raw || !raw.includes('<task-notification>')) return [];
  const out: StampableEvent[] = [];
  let i = 0;
  for (const m of raw.matchAll(TASK_NOTIFICATION_RE)) {
    const body = m[1];
    const status = tagText(body, 'status');
    // A Monitor hitting its time limit says so ONLY in an <event> with no <status>. It ended normally: completed.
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

/** A Monitor's time-limit notice (two wordings), or undefined. Anchored at the start so a watched
 *  program's own output mentioning these words is not read as the end. */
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

/** A recorded slash command as its event. null for `/model` with a known model: its outcome is drawn from the
 *  reply line instead (modelSwitchFromStdout). */
function slashCommandEvent(command: string, sessionId: string, uuid: string, timestamp: number): StampableEvent | null {
  const model = /^\/model(?:[ \t]+(\S+))?\s*$/.exec(command);
  if (model && (!model[1] || claudeAliasForModelId(model[1]))) return null;
  return { type: 'user-message', sessionId, uuid, timestamp, data: { text: command, slashCommand: true } };
}

/** The model a `/model` reply line says is now on, or null. The command line is recorded even when no switch
 *  happens; only "Set model to <name>" (bold or backticked) means it switched. */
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
 * Claude Code's injected tags and ANSI escapes. local-command-stdout/stderr are stripped, not unwrapped:
 * as a user message they start a turn nothing ever ends ("thinking" forever).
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

// Dedup window: between DEDUP_CAP and 2*DEDUP_CAP recent UUIDs (two-Set rotation).
const DEDUP_CAP = 500;

// A huge delta (/compact rewrite, big paste) read in one go blocks the main thread: cap each read and loop.
const MAX_TAIL_READ_BYTES = 1024 * 1024;

interface WatchedSession {
  desktopSessionId: string;
  claudeSessionId: string;
  cwd: string;
  jsonlPath: string;
  offset: number;
  // The byte the tailer STARTED at: the first history page reads up to it, so page and live never overlap.
  startOffset: number;
  // Incomplete trailing line, as BYTES: decoding halves of a split UTF-8 char corrupts it.
  partialBytes: Buffer;
  // One readNewLines at a time per session (see there).
  reading: boolean;
  rerunQueued: boolean;
  // Tally for the turn in flight: here because one turn spans many reads.
  turnUsage: TurnUsageTally;
  // Rotating two-Set dedup.
  seenUuidsRecent: Set<string>;
  seenUuidsOld: Set<string>;
  watcher: fs.FSWatcher | null;
  // True until fs.watch is attached; after that only on Windows and after a watcher error (attachFsWatch).
  needsPoll: boolean;
  subagentIndex: SubagentIndex;
  subagentWatcher: SubagentWatcher;
  /** Follows this conversation's running workflows; idle with none running. */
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
  // One poll timer for all sessions; exists only while at least one needs polling.
  private globalPollTimer: ReturnType<typeof setInterval> | null = null;
  private pollIntervalMs: number;

  constructor(claudeConfigDir?: string, pollIntervalMs = 2000) {
    super();
    this.claudeConfigDir = claudeConfigDir || path.join(os.homedir(), '.claude', 'projects');
    this.pollIntervalMs = pollIntervalMs;
  }

  startWatching(desktopSessionId: string, claudeSessionId: string, cwd: string, transcriptPath?: string): void {
    if (this.sessions.has(desktopSessionId)) {
      this.stopWatching(desktopSessionId);
    }

    // Prefer Claude Code's own transcript_path; the slug mirror is only the fallback.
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

    // Start at the END of an existing file: history comes from transcript-page.ts.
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

    // No file yet: the global poll picks it up.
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

  /** Where the tailer started (the first history page's END). 0 if the file did not exist yet. */
  getStartOffset(desktopSessionId: string): number {
    return this.sessions.get(desktopSessionId)?.startOffset ?? 0;
  }

  /** What transcript-page.ts needs, or null. Returned as data: importing the reader here would be circular. */
  /** The steps of helpers whose files arrived after the chat was opened, to be drawn into cards already on screen. */
  async helperEvents(desktopSessionId: string, agentIds: ReadonlySet<string>): Promise<TranscriptEvent[]> {
    const s = this.sessions.get(desktopSessionId);
    if (!s) return [];
    const index = new SubagentIndex({ maxParents: Infinity });
    const lines = readline.createInterface({ input: fs.createReadStream(s.jsonlPath, 'utf8'), crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.includes('"Agent"')) continue;
        for (const ev of parseTranscriptLine(line.trim(), desktopSessionId, undefined, 'recorded')) {
          if (ev.type === 'tool-use' && ev.data.toolName === 'Agent' && ev.data.toolUseId) {
            index.recordParentAgentToolUse(ev.data.toolUseId, (ev.data.toolInput?.description as string) || '', (ev.data.toolInput?.subagent_type as string) || '');
          }
        }
      }
    } catch { return []; /* benign: no transcript yet, so no card is on screen */ }
    const subagentsDir = path.join(path.dirname(s.jsonlPath), s.claudeSessionId, 'subagents');
    return new SubagentWatcher({ sessionId: desktopSessionId, subagentsDir, index, emit: () => {} }).getHistory(index, agentIds);
  }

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

  stopWatching(desktopSessionId: string): void {
    const session = this.sessions.get(desktopSessionId);
    if (!session) return;
    this.cleanupSession(session);
    this.sessions.delete(desktopSessionId);
    this.stopGlobalPollIfIdle();
  }

  stopAll(): void {
    for (const session of this.sessions.values()) {
      this.cleanupSession(session);
    }
    this.sessions.clear();
    this.stopGlobalPollIfIdle();
  }

  /** Manual read, for tests and missed fs.watch notifications. */
  readNewLinesForSession(desktopSessionId: string): void {
    const session = this.sessions.get(desktopSessionId);
    if (session) {
      void this.readNewLines(session);
    }
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private attachFsWatch(session: WatchedSession): void {
    try {
      session.watcher = fs.watch(session.jsonlPath, (eventType) => {
        // The watch is on the inode: a rename-replace leaves it silent forever, so re-watch by path.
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
      // Only Windows drops fs.watch notifications once armed (ReadDirectoryChangesW overflow), so only it keeps
      // polling. A network mount that silently sends no events is not covered.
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

  /** Starts the shared poll timer if a session needs it; it stops itself once none does. */
  private ensureGlobalPoll(): void {
    if (this.globalPollTimer) return;
    if (![...this.sessions.values()].some((s) => s.needsPoll)) return;
    this.globalPollTimer = setInterval(() => {
      let stillNeeded = false;
      for (const session of this.sessions.values()) {
        if (!session.needsPoll) continue;
        // No existsSync here (blocking): readNewLinesOnce stats asynchronously and tolerates a missing file.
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
   * One read per session at a time; triggers arriving mid-read coalesce into one rerun. Overlapping reads
   * double-emit events and can corrupt the partial-line carry, silently dropping a message.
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
      // Never reject: every call site is fire-and-forget, so an EIO would take down the main process.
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

    // /clear and /compact can shrink the file: restart at 0 and drop the carry, or new events are skipped.
    if (fileSize < session.offset) {
      session.offset = 0;
      session.partialBytes = Buffer.alloc(0);
    }
    if (fileSize <= session.offset) return;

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

    // Advance by what was ACTUALLY read and never decode past it: a short read leaves zero-fill in the buffer.
    session.offset += bytesRead;
    if (bytesRead === 0) return;

    // Rerun only after progress: retrying a failed or 0-byte read immediately would spin and starve the libuv
    // threads. Set before the "no complete line" return, since a capped read may end mid-line.
    if (bytesRead < remaining) session.rerunQueued = true;

    // Stitch the byte carry BEFORE decoding (split UTF-8 chars).
    const fresh = buffer.subarray(0, bytesRead);
    const combined = session.partialBytes.length
      ? Buffer.concat([session.partialBytes, fresh])
      : fresh;
    const lastNewline = combined.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      // Buffer.from copies, so no view into the large read buffer is retained.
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

      // Claude Code rewrites a line under the same uuid as it grows. On a repeat only assistant-text is skipped;
      // tool events dedup by toolUseId in the reducer. The reducer would NOT absorb a repeated user-message.
      const lineUuid = events[0].uuid;
      const isRepeat =
        !!lineUuid && (session.seenUuidsRecent.has(lineUuid) || session.seenUuidsOld.has(lineUuid));
      if (lineUuid) {
        session.seenUuidsRecent.add(lineUuid);
        // Rotate instead of rebuild when the recent set fills.
        if (session.seenUuidsRecent.size > DEDUP_CAP) {
          session.seenUuidsOld = session.seenUuidsRecent;
          session.seenUuidsRecent = new Set();
        }
      }

      for (const event of events) {
        if (isRepeat && event.type === 'assistant-text') continue;
        // Isolate each emit: the offset has already advanced, so a throwing listener would strand the rest.
        // Emit the parent before flushing its subagent events, or the reducer drops them.
        try {
          this.emit('transcript-event', event);
        } catch (err) {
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
          // Its JSONL is about to appear: discover it now, not on the slow dir poll.
          session.subagentWatcher.kickScan();
        }
        if (event.type === 'tool-result' && event.data.toolUseId && !event.data.backgroundTaskId) {
          // A finished Agent call: final read, then release its watch (no-op for other tools). Not for a
          // background launch, whose result lands when the helper STARTS; its end notice settles it.
          void session.subagentWatcher.settleByParent(event.data.toolUseId);
        }
        if (event.type === 'background-task' && event.data.toolUseId) {
          void session.subagentWatcher.settleByParent(event.data.toolUseId);
          session.workflowWatcher.end(event.data.toolUseId);
        }
        // A Workflow launch receipt names its run folder; the watcher refuses folders outside this conversation's.
        if (event.type === 'tool-result' && event.data.toolUseId && event.data.backgroundTaskId && !event.data.parentAgentToolUseId) {
          const runDir = workflowRunDirOf(event.data.toolResult ?? '');
          if (runDir) session.workflowWatcher.track(event.data.toolUseId, runDir);
        }
      }
    }
  }
}
