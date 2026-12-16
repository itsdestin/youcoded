// Pure ACP -> TranscriptEvent translation (investigation 03-the-map.md §5, checked against the recordings in
// tests/fixtures/agy-acp/). No I/O, no process, no clock of its own: ids and time are injected so tests are exact.
//
// Two outputs, deliberately separate:
//   events — what the chat timeline draws (the existing TranscriptEvent union; no new event types).
//   side   — everything ACP says that is NOT a transcript line (title, usage, command list, mode, plan,
//            permission asks); slice 2 routes these to the naming, status bar, drawer and permission-card paths.
import { randomUUID } from 'node:crypto';
import type { StructuredPatchHunk, TranscriptEvent, TranscriptUsage } from '../../shared/types';
import {
  AcpRpcError, AgyProcessError, isRecord,
  type AcpCommand, type AcpContentBlock, type AcpPermissionOption, type AcpPermissionOutcome, type AcpPermissionRequest,
  type AcpPlanEntry, type AcpPromptResult, type AcpSessionNotification, type AcpToolCallFields, type AcpToolContent, type AcpTurnUsage,
} from './acp-types';
import { QUESTION_TOOL, cardQuestions, questionsFromCall, type AgyCardQuestion, type AgyQuestionAsk, type AgyQuestionField } from './questions';

/** A permission ask, normalised for the card. The options are agy's own and must be shown verbatim (they state scope). */
interface AgyPermissionAsk {
  /** Our id for the card: `agy-` + the JSON-RPC request id, so it cannot collide with a native broker id. */
  requestId: string;
  toolUseId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  options: AcpPermissionOption[];
}

type AgySideUpdate =
  | { kind: 'title'; title: string }
  | { kind: 'usage'; used?: number; size?: number; turnUsage?: AcpTurnUsage }
  | { kind: 'commands'; commands: AcpCommand[] }
  | { kind: 'mode'; currentModeId: string }
  | { kind: 'plan'; entries: AcpPlanEntry[] }
  | { kind: 'permission'; ask: AgyPermissionAsk }
  /** A turn ended for a reason other than `end_turn` (refusal, max_tokens, max_turn_requests, or one this build does not know). The turn-complete event carries the same `stopReason`; this is the unmissable copy for the host to surface. */
  | { kind: 'abnormal-stop'; stopReason: string }
  /** An update kind this build does not know. Carried (never dropped silently, never crashed on) so drift is visible. */
  | { kind: 'unknown'; updateKind: string };

export interface AcpTranslation { events: TranscriptEvent[]; side: AgySideUpdate[] }

export interface TranslatorOptions {
  /** The YouCoded session id the events belong to. */
  sessionId: string;
  /** Model name stamped on turn-complete when known. */
  model?: string;
  now?: () => number;
  newUuid?: () => string;
}

interface OpenTool { toolUseId: string; toolName: string; toolInput: Record<string, unknown> }

const EMPTY: AcpTranslation = { events: [], side: [] };

/** Text of a content block, or '' for a kind we cannot show as text (image, audio, unknown). */
function blockText(block: AcpContentBlock | undefined): string {
  return block && block.type === 'text' && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '';
}

function str(value: unknown): string | undefined { return typeof value === 'string' && value !== '' ? value : undefined; }

/** The agent's own raw input as a plain object (agy sends `rawInput` and a copy in `args`). */
function inputOf(call: AcpToolCallFields): Record<string, unknown> {
  const raw = isRecord(call.rawInput) ? call.rawInput : isRecord(call.args) ? call.args : {};
  return raw;
}

function diffOf(call: AcpToolCallFields): Extract<AcpToolContent, { type: 'diff' }> | undefined {
  return (call.content ?? []).find((c): c is Extract<AcpToolContent, { type: 'diff' }> => c.type === 'diff' && typeof (c as { path?: unknown }).path === 'string');
}

/**
 * Name and input in the vocabulary our tool cards already draw, chosen by ACP `kind` (agy's names are kept in
 * `agyTool` for anything that wants them). Unknown kinds keep agy's own title so the card is never blank.
 */
export function toolShape(call: AcpToolCallFields): { toolName: string; toolInput: Record<string, unknown> } {
  const raw = inputOf(call);
  const agyTool = call.name;
  const path = str(raw.Path) ?? str(raw.path) ?? str(raw.AbsolutePath) ?? str(raw.TargetFile) ?? str(call.locations?.[0]?.path);
  // WHY the input is ONLY the questions: agy's question then draws, binds and finishes as the same card a native or Claude Code question does.
  if (agyTool === 'ask_question') return { toolName: QUESTION_TOOL, toolInput: { questions: questionsFromCall(raw) } };
  switch (call.kind) {
    case 'execute':
      // WHY never the title: it is agy's label for the step, not the command. A permission subject built from it could be saved as an
      // "Always allow" rule and later approve a different command; with no real command the input is empty (and so never rememberable).
      return { toolName: 'Bash', toolInput: { command: str(raw.CommandLine) ?? str(raw.command) ?? '', description: str(raw.toolSummary), agyTool } };
    case 'edit': {
      const diff = diffOf(call);
      const file = diff?.path ?? path ?? '';
      // WHY by agy's tool name, not the diff: in the recordings `tool_call` is announced BEFORE its diff arrives
      // (the diff rides the completed update), so the card must be named from what is known at announce time.
      // An edit/replace tool (or a diff that already carries old text) is an Edit; a whole-file write is a Write.
      if ((diff && typeof diff.oldText === 'string') || /edit|replace/i.test(agyTool ?? '')) {
        return { toolName: 'Edit', toolInput: { file_path: file, ...(diff && typeof diff.oldText === 'string' ? { old_string: diff.oldText, new_string: diff.newText } : {}), agyTool } };
      }
      return { toolName: 'Write', toolInput: { file_path: file, content: diff?.newText ?? str(raw.Content) ?? str(raw.content) ?? '', agyTool } };
    }
    case 'read': return { toolName: 'Read', toolInput: { file_path: path ?? '', agyTool } };
    case 'fetch': return { toolName: 'WebFetch', toolInput: { url: str(raw.Url) ?? str(raw.url) ?? str(raw.URL) ?? '', agyTool } };
    case 'search': return { toolName: 'WebSearch', toolInput: { query: str(raw.Query) ?? str(raw.query) ?? call.title ?? '', agyTool } };
    default:
      // WHY agy's own title/name: an unknown tool must draw as a labelled generic card, not a blank one.
      return { toolName: call.title ?? agyTool ?? 'Tool', toolInput: { ...raw, agyTool } };
  }
}

/** A whole-file diff as one hunk. agy's diff content carries the new text (and old text when it has it). */
function patchOf(diff: Extract<AcpToolContent, { type: 'diff' }>): StructuredPatchHunk[] {
  const split = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));
  const before = typeof diff.oldText === 'string' ? split(diff.oldText) : [];
  const after = split(diff.newText);
  return [{
    oldStart: before.length ? 1 : 0, oldLines: before.length,
    newStart: after.length ? 1 : 0, newLines: after.length,
    lines: [...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`)],
  }];
}

function resultText(call: AcpToolCallFields): string {
  const text = (call.content ?? [])
    .map((c) => (c.type === 'content' ? blockText((c as { content?: AcpContentBlock }).content) : ''))
    .filter(Boolean).join('\n');
  if (text) return text;
  if (isRecord(call.rawOutput) && typeof call.rawOutput.output === 'string') return call.rawOutput.output;
  return typeof call.rawOutput === 'string' ? call.rawOutput : '';
}

function toUsage(usage: AcpTurnUsage | undefined): TranscriptUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.cachedReadTokens ?? 0,
    cacheCreationTokens: usage.cachedWriteTokens ?? 0,
  };
}

/**
 * One translator per chat. It holds only what translation needs across messages: the tool calls still open,
 * how many prompts are in flight, and a turn counter for part ids.
 */
export class AcpTranslator {
  private readonly open = new Map<string, OpenTool>();
  private readonly known = new Set<string>();
  /** Question cards already asking something: a second question never takes one over. */
  private readonly asked = new Set<string>();
  private inFlight = 0;
  private exitReported = false;
  private turn = 0;
  private readonly now: () => number;
  private readonly newUuid: () => string;

  /** A live model switch: later turn-complete events carry the new model's id. */
  setModel(model: string): void { this.options.model = model; }

  constructor(private readonly options: TranslatorOptions) {
    this.now = options.now ?? Date.now;
    this.newUuid = options.newUuid ?? randomUUID;
  }

  private event<T extends TranscriptEvent['type']>(type: T, data: Extract<TranscriptEvent, { type: T }>['data']): TranscriptEvent {
    return { type, sessionId: this.options.sessionId, uuid: this.newUuid(), timestamp: this.now(), data } as TranscriptEvent;
  }

  /** Call when a `session/prompt` request is SENT (also for a mid-turn one). */
  beginPrompt(): void {
    if (this.inFlight === 0) this.turn += 1;
    this.inFlight += 1;
  }

  /** Call with each `session/prompt` result. Only the LAST outstanding prompt ends the turn (see below). */
  endPrompt(result: AcpPromptResult): AcpTranslation {
    this.inFlight = Math.max(0, this.inFlight - 1);
    // WHY: a message sent mid-turn is folded into the running turn (recording s3: the steering prompt's first
    // request answered end_turn quickly while the agent kept working - the host stamps the user's line when it SENDS, not when
    // this answer arrives, because a real agy can answer long after the text it influenced). Ending the turn there would drop the
    // thinking indicator while output still streams, so only the last outstanding prompt closes the turn.
    if (this.inFlight > 0) return EMPTY;
    const events: TranscriptEvent[] = [];
    const usage = toUsage(result.usage);
    if (result.stopReason === 'cancelled') {
      // ACP: after a cancel the client SHOULD mark unfinished tool calls cancelled.
      events.push(...this.failOpenTools('Cancelled'));
      events.push(this.event('user-interrupt', { ...(usage ? { usage } : {}) }));
    } else {
      events.push(this.event('turn-complete', {
        stopReason: String(result.stopReason),
        ...(this.options.model ? { model: this.options.model } : {}),
        ...(usage ? { usage } : {}),
      }));
    }
    // WHY a side update too: `refusal` and `max_tokens` end the turn without an answer, and as a plain turn-complete they
    // looked like a normal ending. The host decides how to show them (no UI in slice 1); the kind makes them findable.
    const normal = result.stopReason === 'end_turn' || result.stopReason === 'cancelled';
    return { events, side: normal ? [] : [{ kind: 'abnormal-stop', stopReason: String(result.stopReason) }] };
  }

  /**
   * A failed `session/prompt`. Never guesses a cause: states what agy said.
   * WHO CALLS WHAT (the host, slice 2): call this for the prompt's rejection, and `processExited` from the client's 'exit'
   * event. They can both fire for one crash (the client rejects the pending prompt with an AgyProcessError AND emits
   * 'exit'); that is safe — a rejection that is an AgyProcessError returns nothing here, because `processExited` is the
   * ONE place that reports a dead process, so the user sees a single session-error line however the host wires it.
   */
  promptFailed(error: unknown): AcpTranslation {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (error instanceof AgyProcessError) return EMPTY;
    const text = error instanceof AcpRpcError && error.code === -32000
      ? 'Antigravity says you are not signed in.'
      : `Antigravity reported an error: ${error instanceof Error ? error.message : String(error)}`;
    return { events: [...this.failOpenTools('This step did not finish.'), this.event('session-error', { text })], side: [] };
  }

  /**
   * A mid-turn steer that agy refused (e.g. -32603 "waiting for a permission or question answer"). The turn it tried to join is
   * still running and will finish normally, so unlike `promptFailed` this closes nothing and reports no error: it only forgets the prompt.
   */
  steerRejected(): void { this.inFlight = Math.max(0, this.inFlight - 1); }

  /** agy refused the model the chat was set to on resume. Not fatal: the chat opens on agy's own model, and the person is told once. */
  modelRefused(reason: string): AcpTranslation {
    return { events: [this.event('session-error', { text: `Antigravity could not switch to the model you chose for this chat (${reason.slice(0, 200)}), so it is using its own model.` })], side: [] };
  }

  /** The `agy acp` process ended (crash, spawn failure or otherwise). Reports once per translator (one per chat/process); see `promptFailed`. */
  processExited(info: { code: number | null; signal: NodeJS.Signals | null }): AcpTranslation {
    if (this.exitReported) return EMPTY;
    this.exitReported = true;
    this.inFlight = 0;
    const how = info.code !== null ? `exit code ${info.code}` : `signal ${info.signal ?? 'unknown'}`;
    return { events: [...this.failOpenTools('Antigravity stopped before this step finished.'), this.event('session-error', { text: `Antigravity stopped unexpectedly (${how}).` })], side: [] };
  }

  /** One `session/update` notification. */
  update(notification: AcpSessionNotification): AcpTranslation {
    const u = notification.update;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = blockText((u as { content: AcpContentBlock }).content);
        if (!text) return EMPTY;
        const partId = str((u as { messageId?: unknown }).messageId) ?? `text-${this.turn}`;
        return { events: [this.event('assistant-text', { text, partId })], side: [] };
      }
      case 'agent_thought_chunk': {
        const text = blockText((u as { content: AcpContentBlock }).content);
        if (!text) return EMPTY;
        // WHY a prefix: a thought and the reply it precedes can carry the same step id; one part id would merge them.
        const partId = `thought:${str((u as { messageId?: unknown }).messageId) ?? this.turn}`;
        return { events: [this.event('assistant-thinking', { text, partId })], side: [] };
      }
      case 'user_message_chunk': {
        // Only seen while replaying a loaded conversation; live user messages are emitted by us at send time.
        const text = blockText((u as { content: AcpContentBlock }).content);
        return text ? { events: [this.event('user-message', { text })], side: [] } : EMPTY;
      }
      case 'tool_call': return this.toolUpdate(u as AcpToolCallFields);
      case 'tool_call_update': return this.toolUpdate(u as AcpToolCallFields);
      case 'session_info_update': {
        const title = str((u as { title?: unknown }).title);
        return title ? { events: [], side: [{ kind: 'title', title }] } : EMPTY;
      }
      case 'usage_update': {
        const x = u as { used?: number; size?: number; _meta?: { antigravity?: { turnUsage?: AcpTurnUsage } } };
        return { events: [], side: [{ kind: 'usage', used: x.used, size: x.size, turnUsage: x._meta?.antigravity?.turnUsage }] };
      }
      case 'available_commands_update': return { events: [], side: [{ kind: 'commands', commands: (u as { availableCommands?: AcpCommand[] }).availableCommands ?? [] }] };
      case 'current_mode_update': {
        const mode = str((u as { currentModeId?: unknown }).currentModeId);
        return mode ? { events: [], side: [{ kind: 'mode', currentModeId: mode }] } : EMPTY;
      }
      // WHY nothing here: the host reads config_option_update itself (it keeps the option lists to know which family/levels are valid) and
      // publishes the `config` side update; the translator has no state for it.
      case 'config_option_update': return EMPTY;
      case 'plan': return { events: [], side: [{ kind: 'plan', entries: (u as { entries?: AcpPlanEntry[] }).entries ?? [] }] };
      default: return { events: [], side: [{ kind: 'unknown', updateKind: String(u.sessionUpdate) }] };
    }
  }

  /**
   * An agent->client `session/request_permission`. The tool card is announced first if it has not been.
   * WHY the card id carries the chat id: agy numbers its asks per PROCESS (every chat's first ask is id 1), and the permission map
   * and the card's respond are app-wide, so a bare agy id let Allow on chat A answer chat B's ask.
   */
  permissionRequest(requestId: string | number, request: AcpPermissionRequest): AcpTranslation {
    const announced = this.toolUpdate(request.toolCall);
    const shape = toolShape(request.toolCall);
    const ask: AgyPermissionAsk = {
      requestId: `agy:${this.options.sessionId}:${requestId}`, toolUseId: request.toolCall.toolCallId, toolName: shape.toolName,
      // WHY rawInput too: the tool-use event keeps it, and the card/permission floor should see everything agy actually sent.
      toolInput: { ...shape.toolInput, ...(request.toolCall.rawInput !== undefined ? { rawInput: request.toolCall.rawInput } : {}) }, options: request.options ?? [],
    };
    return { events: announced.events, side: [...announced.side, { kind: 'permission', ask }] };
  }

  /**
   * An agent->client question (`elicitation/create`). It belongs to the `ask_question` call with the same id, or, when it names no call,
   * to the one such call still waiting to be asked; that call's card becomes the question card. WHY a card of its own otherwise: with
   * several calls open we would be guessing which it is, and borrowing another tool's card would show one tool's name over another's buttons.
   */
  questionRequest(requestId: string | number, toolCallId: string | undefined, fields: AgyQuestionField[]): { events: TranscriptEvent[]; ask: AgyQuestionAsk } {
    const { events, toolUseId, toolInput } = this.questionCard(toolCallId, cardQuestions(fields));
    return { events, ask: { requestId: `agy:${this.options.sessionId}:${requestId}`, toolUseId, fields, toolInput } };
  }

  /** A question we could not draw: its card (found or made the same way), already finished. WHY a transcript line: unlike a side note it is saved and replayed. */
  questionSkipped(toolCallId: string | undefined, questions: AgyCardQuestion[], shown: string): AcpTranslation {
    const { events, toolUseId } = this.questionCard(toolCallId, questions);
    return { events: [...events, ...this.questionSettled(toolUseId, shown, true).events], side: [] };
  }

  private questionCard(toolCallId: string | undefined, questions: AgyCardQuestion[]): { events: TranscriptEvent[]; toolUseId: string; toolInput: AgyQuestionAsk['toolInput'] } {
    const waiting = [...this.open.values()].filter((t) => t.toolName === QUESTION_TOOL && !this.asked.has(t.toolUseId));
    const call = toolCallId ? waiting.find((t) => t.toolUseId === toolCallId) : waiting.length === 1 ? waiting[0] : undefined;
    const toolUseId = call?.toolUseId ?? (toolCallId && !this.known.has(toolCallId) ? toolCallId : `question-${this.newUuid()}`);
    this.asked.add(toolUseId);
    if (call) return { events: [], toolUseId, toolInput: { questions } };
    // WHY `card`: the screen finds a question's card by its input, so with other question cards open this one must not read the same as any of them.
    const toolInput = { questions, ...(waiting.length ? { card: toolUseId } : {}) };
    this.known.add(toolUseId);
    this.open.set(toolUseId, { toolUseId, toolName: QUESTION_TOOL, toolInput });
    return { events: [this.event('tool-use', { toolUseId, toolName: QUESTION_TOOL, toolInput })], toolUseId, toolInput };
  }

  /**
   * The question is settled: finish its card with what was answered. WHY here and not from agy's own `completed`: that update carries no
   * text, and after a closed chat it never comes, which would leave an unfinished question in the saved conversation.
   */
  questionSettled(toolUseId: string, shown: string, isError: boolean): AcpTranslation {
    // WHY the name check: a question can name another tool's call, and that tool is still running.
    if (this.open.get(toolUseId)?.toolName !== QUESTION_TOOL) return EMPTY;
    this.open.delete(toolUseId);
    return { events: [this.event('tool-result', { toolUseId, toolName: QUESTION_TOOL, toolResult: shown, isError })], side: [] };
  }

  private toolUpdate(call: AcpToolCallFields): AcpTranslation {
    const id = call.toolCallId;
    if (typeof id !== 'string' || id === '') return EMPTY;
    const events: TranscriptEvent[] = [];
    const shape = toolShape(call);
    if (!this.known.has(id)) {
      this.known.add(id);
      this.open.set(id, { toolUseId: id, toolName: shape.toolName, toolInput: shape.toolInput });
      events.push(this.event('tool-use', { toolUseId: id, toolName: shape.toolName, toolInput: { ...shape.toolInput, ...(call.rawInput !== undefined && shape.toolName !== QUESTION_TOOL ? { rawInput: call.rawInput } : {}) } }));
    }
    if (call.status === 'completed' || call.status === 'failed') {
      const opened = this.open.get(id);
      if (opened) {
        this.open.delete(id);
        const diff = diffOf(call);
        const text = resultText(call);
        events.push(this.event('tool-result', {
          toolUseId: id,
          toolName: opened.toolName === 'Write' || opened.toolName === 'Edit' ? opened.toolName : shape.toolName,
          toolResult: text || (diff ? `Wrote ${diff.path}` : ''),
          isError: call.status === 'failed',
          ...(diff ? { structuredPatch: patchOf(diff) } : {}),
        }));
      }
    }
    return { events, side: [] };
  }

  /** Close every still-open tool card as an error so nothing keeps spinning after a cancel, failure or crash. */
  private failOpenTools(message: string): TranscriptEvent[] {
    const out: TranscriptEvent[] = [];
    for (const tool of this.open.values()) out.push(this.event('tool-result', { toolUseId: tool.toolUseId, toolName: tool.toolName, toolResult: message, isError: true }));
    this.open.clear();
    return out;
  }
}

/**
 * Which of agy's own options a plain Allow or Deny maps to; null when it offered none of that kind (never invent an id).
 * NOT a wire answer: `null` must never be sent as `{outcome: null}`. Hosts use `permissionResult`, which turns null into
 * `{outcome:'cancelled'}` — the one answer that is always protocol-valid and never allows anything.
 */
export function permissionOutcome(options: AcpPermissionOption[], decision: 'allow' | 'deny' | 'cancel'): AcpPermissionOutcome | null {
  if (decision === 'cancel') return { outcome: 'cancelled' };
  const kinds = decision === 'allow' ? ['allow_once'] : ['reject_once'];
  const picked = options.find((o) => kinds.includes(o.kind));
  return picked ? { outcome: 'selected', optionId: picked.optionId } : null;
}

/** The `session/request_permission` RESULT for a plain decision: always protocol-valid. No matching option => cancelled (a refusal that invents nothing). */
export function permissionResult(options: AcpPermissionOption[], decision: 'allow' | 'deny' | 'cancel'): { outcome: AcpPermissionOutcome } {
  return { outcome: permissionOutcome(options, decision) ?? { outcome: 'cancelled' } };
}
