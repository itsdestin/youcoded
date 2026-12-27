// Pure ACP -> TranscriptEvent translation (recordings in tests/fixtures/agy-acp/). No I/O; ids and time are injected.
// `events` is what the timeline draws; `side` is everything else ACP says, routed by the host and manager.
import { randomUUID } from 'node:crypto';
import type { TranscriptEvent, TranscriptUsage } from '../../shared/types';
import { AGY_SIGN_IN_REQUIRED } from '../../shared/agy-errors';
import { AGY_NO_ANSWER } from '../../shared/agy-subagent-words';
import type { AgySideUpdate } from '../../shared/agy-side-update';
import {
  AgyProcessError, agentWords, isRecord, isSignedOut,
  type AcpCommand, type AcpContentBlock, type AcpPermissionOption, type AcpPermissionRequest,
  type AcpPlanEntry, type AcpPromptResult, type AcpSessionNotification, type AcpToolCallFields, type AcpToolContent, type AcpTurnUsage,
} from './acp-types';
import { changedLines } from './changed-lines';
import { QUESTION_TOOL, cardQuestions, type AgyCardQuestion, type AgyQuestionAsk, type AgyQuestionField } from './questions';
import { planCard } from './plan-file';
import { commandOutput, namedToolShape, rawInputOf, savedImagePath, unknownToolShape, wasTerminated, withOthers } from './tool-shapes';

/** agy's words when it gave up waiting for an approval. */
// Anchored, and read only from agy's `rawOutput`: command output that quotes them did run.
const UNANSWERED = /^permission check failed\b[\s\S]*timed out waiting for user response/i;

/** A permission ask, normalised for the card. The options are agy's own and must be shown verbatim (they state scope). */
interface AgyPermissionAsk {
  /** `agy-` + the JSON-RPC request id, so it cannot collide with a native broker id. */
  requestId: string;
  toolUseId: string;
  toolName: string;
  /** `shownInput` plus agy's untouched arguments as `rawInput`: what the safety checks read. */
  toolInput: Record<string, unknown>;
  /** Exactly the input the tool card was given, so both bind to one card. */
  shownInput: Record<string, unknown>;
  /** What the safety checks judge instead of `toolName`/`toolInput`, for a file tool drawn raw. */
  checkAs?: { toolName: string; toolInput: Record<string, unknown> };
  options: AcpPermissionOption[];
  /** agy's own message: decides whether "Always allow" may cover it (grants.ts). */
  call: AcpToolCallFields;
  meta?: unknown;
}

type TranslatedSide =
  | Extract<AgySideUpdate, { kind: 'usage' | 'commands' | 'mode' | 'plan' }>
  | { kind: 'title'; title: string }
  | { kind: 'permission'; ask: AgyPermissionAsk }
  /** An update kind this build does not know: carried so drift is visible. */
  | { kind: 'unknown'; updateKind: string }
  /** A non-text part (picture, sound, file link): not drawn, logged by type. */
  | { kind: 'unshown'; updateKind: string; blockType: string };

export interface AcpTranslation { events: TranscriptEvent[]; side: TranslatedSide[] }

export interface TranslatorOptions {
  sessionId: string;
  model?: string;
  /** Is this path one of Antigravity's own files (own-files.ts)? Absent = none is. */
  ownFile?: (path: string) => boolean;
  now?: () => number;
  newUuid?: () => string;
}

interface OpenTool {
  toolUseId: string; toolName: string; status?: string;
  /** The command line, for reading its exit code. */
  command: string;
  /** A background command agy has reported as over, so far without saying how (see finish). */
  ended?: boolean;
  /** 'background': the turn ended and it runs on. 'closed': card closed with no result; a late one still fills it. */
  after?: 'background' | 'closed';
}

/** Also named in the renderer's tool-group-summary.ts. */
const OWN_FILES_TOOL = 'Looked in its own files';

const EMPTY: AcpTranslation = { events: [], side: [] };

/** An ask's id: 128 random bits, then agy's own request number (the replayed recordings are matched by it). WHY one word with no
 *  colons or chat id: a paired device may answer it, and the check on what a peer sends accepts only an unguessable word, the shape
 *  the assistant's own asks have (mesh/watch/policy.ts). */
const askId = (rpcId: string | number): string => `agy-${randomUUID().replaceAll('-', '')}-${String(rpcId).replace(/[^A-Za-z0-9]/g, '').slice(0, 20)}`;

/** Text of a content block, or '' for a kind we cannot show as text (image, audio, unknown). */
function blockText(block: AcpContentBlock | undefined): string {
  return block && block.type === 'text' && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '';
}

/** Log notes (type only, never content) for the parts blockText drops: nothing agy sends vanishes without a trace. */
function unshownParts(updateKind: string, blocks: Array<AcpContentBlock | undefined>): TranslatedSide[] {
  return blocks.filter((b) => b && b.type !== 'text').map((b) => ({ kind: 'unshown', updateKind, blockType: String(b!.type) }));
}

function str(value: unknown): string | undefined { return typeof value === 'string' && value !== '' ? value : undefined; }

function diffOf(call: AcpToolCallFields): Extract<AcpToolContent, { type: 'diff' }> | undefined {
  return (call.content ?? []).find((c): c is Extract<AcpToolContent, { type: 'diff' }> => c.type === 'diff' && typeof (c as { path?: unknown }).path === 'string');
}

/** `edit_file`'s several-changes form as Claude Code writes it. Null when any entry is not a plain change (card stays raw).
 *  `whole` false = show the raw list too. */
function severalEdits(list: unknown): { edits: Array<{ old_string: string; new_string: string }>; whole: boolean } | null {
  if (!Array.isArray(list) || !list.length) return null;
  const edits = list.map((e) => (isRecord(e) && typeof e.Target === 'string' && typeof e.Replacement === 'string' ? { old_string: e.Target, new_string: e.Replacement } : null));
  if (!edits.every((e) => e !== null)) return null;
  // A change naming its own file would be drawn, and checked, as a change to the call's file.
  if (list.some((e) => Object.keys(e as object).some((key) => /path|file|uri|url|folder|dir/i.test(key)))) return null;
  return { edits, whole: list.every((e) => Object.keys(e as object).every((key) => key === 'Target' || key === 'Replacement')) };
}

/** `StartLine`/`EndLine` (1-based, inclusive) as Read's `offset`/`limit`; null when not a sane range. */
function lineRange(start: unknown, end: unknown): { offset: number; limit?: number } | null {
  const line = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
  if ((start !== undefined && !line(start)) || (end !== undefined && !line(end)) || (start === undefined && end === undefined)) return null;
  const from = (start as number | undefined) ?? 1;
  if (end === undefined) return { offset: from };
  return (end as number) < from ? null : { offset: from, limit: (end as number) - from + 1 };
}

/** Name and input in our tool cards' vocabulary. When the one telling argument is missing, agy's raw form is kept: an approval
 *  must never show an empty command, page or file. */
export function toolShape(call: AcpToolCallFields): { toolName: string; toolInput: Record<string, unknown> } {
  const named = namedToolShape(call);
  if (named) return named;
  const raw = rawInputOf(call);
  /** The first of these keys that holds text. */
  const pick = (...keys: string[]): { key: string; value: string } | undefined => {
    const key = keys.find((k) => str(raw[k]) !== undefined);
    return key === undefined ? undefined : { key, value: raw[key] as string };
  };
  // A nameless tool goes by kind; an unknown name does not.
  const isOneOf = (...names: string[]): boolean => call.name === undefined || names.includes(call.name);
  switch (call.kind) {
    case 'execute': {
      // Never the title: it is agy's label, and an "Always allow" saved from it could approve a different command.
      const command = pick('CommandLine', 'command');
      if (!command) return unknownToolShape(call);
      const description = str(raw.toolSummary);
      // An unknown runner still gets a command card (the removal and secret-file checks read it), with its name shown.
      const also = isOneOf('run_command') ? {} : { Tool: call.name };
      // WHY run_in_background: agy's "keeps running" flag is what the app's background-command cards already read.
      return { toolName: 'Bash', toolInput: withOthers(call, [command.key], { command: command.value, ...(description ? { description } : {}), ...(raw.IsDaemon === true ? { run_in_background: true } : {}) }, also) };
    }
    case 'edit': {
      // Only these two names keep all arguments: saying "creating"/"editing" on an approval for another tool would be a guess.
      const file = pick('Path', 'path', 'AbsolutePath', 'TargetFile');
      if (call.name === 'edit_file' && file && typeof raw.Target === 'string' && typeof raw.Replacement === 'string') {
        return { toolName: 'Edit', toolInput: withOthers(call, [file.key, 'Target', 'Replacement'], { file_path: file.value, old_string: raw.Target, new_string: raw.Replacement }) };
      }
      const several = call.name === 'edit_file' && file && raw.Target === undefined && raw.Replacement === undefined ? severalEdits(raw.Edits) : null;
      if (several && file) {
        return { toolName: 'Edit', toolInput: withOthers(call, [file.key, ...(several.whole ? ['Edits'] : [])], { file_path: file.value, edits: several.edits }) };
      }
      if (call.name === 'write_file' && file && typeof raw.Content === 'string') {
        return { toolName: 'Write', toolInput: withOthers(call, [file.key, 'Content'], { file_path: file.value, content: raw.Content }) };
      }
      return unknownToolShape(call);
    }
    case 'read': {
      const file = pick('Path', 'path', 'AbsolutePath', 'TargetFile');
      if (!file || !isOneOf('read_file', 'view_file')) return unknownToolShape(call);
      // As Claude Code's offset/limit, so the Read card words the range on its heading.
      const range = lineRange(raw.StartLine, raw.EndLine);
      return { toolName: 'Read', toolInput: withOthers(call, [file.key, ...(range ? ['StartLine', 'EndLine'] : [])], { file_path: file.value, ...range }) };
    }
    case 'fetch': {
      const url = pick('Url', 'url', 'URL');
      return url && isOneOf('read_url_content', 'fetch_url') ? { toolName: 'WebFetch', toolInput: withOthers(call, [url.key], { url: url.value }) } : unknownToolShape(call);
    }
    case 'search': {
      const query = pick('Query', 'query');
      return query && isOneOf('search_web') ? { toolName: 'WebSearch', toolInput: withOthers(call, [query.key], { query: query.value }) } : unknownToolShape(call);
    }
    default: return unknownToolShape(call);
  }
}

/** What the folder and secret-file checks judge for a tool drawn raw: an edit or read by its path; none named = outside the folder. */
function checkedAs(call: AcpToolCallFields, toolName: string): AgyPermissionAsk['checkAs'] {
  if ((call.kind !== 'edit' && call.kind !== 'read') || toolName === 'Edit' || toolName === 'Write' || toolName === 'Read') return undefined;
  const raw = rawInputOf(call);
  const path = str(raw.Path) ?? str(raw.path) ?? str(raw.AbsolutePath) ?? str(raw.TargetFile) ?? str(call.locations?.[0]?.path) ?? '';
  return { toolName: call.kind === 'edit' ? 'Edit' : 'Read', toolInput: { file_path: path } };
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
  // agy's input excludes cached reads; `inputTokens` means the whole prompt everywhere in the app.
  return {
    inputTokens: (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0),
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens: usage.cachedReadTokens ?? 0,
    cacheCreationTokens: usage.cachedWriteTokens ?? 0,
  };
}

/** One per chat: holds only the open tool calls, prompts in flight and a turn counter. */
export class AcpTranslator {
  private readonly open = new Map<string, OpenTool>();
  private readonly known = new Set<string>();
  /** Cards already asking a question: a second question never takes one over. */
  private readonly asked = new Set<string>();
  /** Steps agy asked permission for: only these can have gone unanswered. */
  private readonly permissionAsked = new Set<string>();
  /** Every `update_steps` call of a turn redraws one card. */
  private stepsCard: string | null = null;
  private readonly stepsCalls = new Map<string, string>();
  private inFlight = 0;
  private exitReported = false;
  private turn = 0;
  private readonly now: () => number;
  private readonly newUuid: () => string;

  /** Undefined stamps no model rather than one agy did not use. */
  setModel(model: string | undefined): void { this.options.model = model; }

  constructor(private readonly options: TranslatorOptions) {
    this.now = options.now ?? Date.now;
    this.newUuid = options.newUuid ?? randomUUID;
  }

  private event<T extends TranscriptEvent['type']>(type: T, data: Extract<TranscriptEvent, { type: T }>['data']): TranscriptEvent {
    return { type, sessionId: this.options.sessionId, uuid: this.newUuid(), timestamp: this.now(), data } as TranscriptEvent;
  }

  /** Call when a `session/prompt` request is SENT (also for a mid-turn one). */
  beginPrompt(): void {
    if (this.inFlight === 0) { this.turn += 1; this.stepsCard = null; this.stepsCalls.clear(); }
    this.inFlight += 1;
  }

  endPrompt(result: AcpPromptResult): AcpTranslation {
    this.inFlight = Math.max(0, this.inFlight - 1);
    // A mid-turn message is folded into the running turn and can answer early, so only the last outstanding prompt ends the turn.
    if (this.inFlight > 0) return EMPTY;
    const events: TranscriptEvent[] = [];
    const usage = toUsage(result.usage);
    if (result.stopReason === 'cancelled') {
      // Not background commands of earlier turns: Stop is not known to end them, so their card waits for agy's report.
      events.push(...this.failOpenTools('Cancelled'));
      events.push(this.event('user-interrupt', { ...(usage ? { usage } : {}) }));
    } else {
      events.push(...this.settleOpenTools());
      events.push(this.event('turn-complete', {
        stopReason: String(result.stopReason),
        ...(this.options.model ? { model: this.options.model } : {}),
        ...(usage ? { usage } : {}),
      }));
    }
    return { events, side: [] };
  }

  /** The answer to our own `/compact`. A plain one streams nothing and gets no turn ending (an empty reply would draw); with
   *  instructions it writes a short reply. No size: agy's number after compaction is the summarising call's, not the conversation's. */
  endCompaction(result: AcpPromptResult, operationId: string, spoke: boolean): AcpTranslation {
    const closing = spoke ? this.endPrompt(result) : EMPTY;
    if (!spoke) this.inFlight = Math.max(0, this.inFlight - 1);
    if (result.stopReason !== 'end_turn') return closing; // stopped, or ended early: nothing was compacted
    // Usage rides one of the two lines only; both are added to the totals.
    const usage = spoke ? undefined : toUsage(result.usage);
    return { events: [...closing.events, this.event('compact-summary', { operationId, ...(usage ? { usage } : {}) })], side: closing.side };
  }

  /** Silent unless something was on screen: the compact card reports the failure. */
  compactionFailed(error: unknown, spoke: boolean): AcpTranslation {
    if (spoke) return this.promptFailed(error);
    this.inFlight = Math.max(0, this.inFlight - 1);
    return EMPTY;
  }

  /** The saved line every screen resets the chat from. */
  cleared(): AcpTranslation { return { events: [this.event('context-clear', {})], side: [] }; }

  /** A failed `session/prompt`; states only what agy said. A crash also emits 'exit': an AgyProcessError returns nothing here so
   *  `processExited` alone reports a dead process. */
  promptFailed(error: unknown): AcpTranslation {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (error instanceof AgyProcessError) return EMPTY;
    const failed = this.failOpenTools('This step did not finish.');
    return { events: [...failed, ...this.refusal(error).events], side: [] };
  }

  /** A code for signed out, so the card offers sign-in; anything else is agy's words. */
  refusal(error: unknown): AcpTranslation {
    const data = isSignedOut(error) ? { text: 'Antigravity says you are not signed in.', errorCode: AGY_SIGN_IN_REQUIRED }
      : { text: `Antigravity reported an error: ${agentWords(error)}` };
    return { events: [this.event('session-error', data)], side: [] };
  }

  folderMissing(words: string): AcpTranslation { return { events: [this.event('session-error', { text: words })], side: [] }; }

  /** A refused mid-turn steer: the running turn continues, so only the prompt count drops. */
  steerRejected(): void { this.inFlight = Math.max(0, this.inFlight - 1); }

  /** Not fatal: the chat opens on agy's settings and says so once. Also fires when only the effort level was refused. */
  modelRefused(reason: string): AcpTranslation {
    return { events: [this.event('session-error', { text: `Antigravity could not use the model or effort level you chose for this chat (${reason.slice(0, 200)}), so it is using its own settings.` })], side: [] };
  }

  /** The process ended. Reports once per translator. */
  processExited(info: { code: number | null; signal: NodeJS.Signals | null }): AcpTranslation {
    if (this.exitReported) return EMPTY;
    this.exitReported = true;
    this.inFlight = 0;
    // Exit code only, never 0 or a signal name: neither tells a person anything.
    const how = info.code !== null && info.code !== 0 ? ` (exit code ${info.code})` : '';
    return { events: [...this.failOpenTools('Antigravity stopped before this step finished.'), ...this.stopBackground(), this.event('session-error', { text: `Antigravity stopped unexpectedly${how}. Send again to continue this chat.` })], side: [] };
  }

  update(notification: AcpSessionNotification): AcpTranslation {
    const u = notification.update;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = blockText((u as { content: AcpContentBlock }).content);
        if (!text) return { events: [], side: unshownParts(u.sessionUpdate, [(u as { content: AcpContentBlock }).content]) };
        const partId = str((u as { messageId?: unknown }).messageId) ?? `text-${this.turn}`;
        return { events: [this.event('assistant-text', { text, partId })], side: [] };
      }
      case 'agent_thought_chunk': {
        const text = blockText((u as { content: AcpContentBlock }).content);
        if (!text) return { events: [], side: unshownParts(u.sessionUpdate, [(u as { content: AcpContentBlock }).content]) };
        // A thought and its reply can share a step id.
        const partId = `thought:${str((u as { messageId?: unknown }).messageId) ?? this.turn}`;
        return { events: [this.event('assistant-thinking', { text, partId })], side: [] };
      }
      case 'user_message_chunk': {
        // Only seen replaying a loaded conversation; live user lines are emitted at send time.
        const text = blockText((u as { content: AcpContentBlock }).content);
        return text ? { events: [this.event('user-message', { text })], side: [] } : { events: [], side: unshownParts(u.sessionUpdate, [(u as { content: AcpContentBlock }).content]) };
      }
      case 'tool_call':
      case 'tool_call_update': {
        const blocks = ((u as AcpToolCallFields).content ?? []).map((c) => (c.type === 'content' ? (c as { content?: AcpContentBlock }).content : undefined));
        return { events: this.toolUpdate(u as AcpToolCallFields), side: unshownParts(u.sessionUpdate, blocks) };
      }
      case 'session_info_update': {
        const title = str((u as { title?: unknown }).title);
        return title ? { events: [], side: [{ kind: 'title', title }] } : EMPTY;
      }
      case 'usage_update': {
        const x = u as { used?: number; size?: number };
        return { events: [], side: [{ kind: 'usage', used: x.used, size: x.size }] };
      }
      case 'available_commands_update': return { events: [], side: [{ kind: 'commands', commands: (u as { availableCommands?: AcpCommand[] }).availableCommands ?? [] }] };
      case 'current_mode_update': {
        const mode = str((u as { currentModeId?: unknown }).currentModeId);
        return mode ? { events: [], side: [{ kind: 'mode', currentModeId: mode }] } : EMPTY;
      }
      // The host handles config_option_update itself.
      case 'config_option_update': return EMPTY;
      case 'plan': return { events: [], side: [{ kind: 'plan', entries: (u as { entries?: AcpPlanEntry[] }).entries ?? [] }] };
      default: return { events: [], side: [{ kind: 'unknown', updateKind: String(u.sessionUpdate) }] };
    }
  }

  /** `session/request_permission`; announces the tool card first if needed. The card id is our own (agy numbers asks per process,
   *  and the permission map is app-wide). */
  permissionRequest(requestId: string | number, request: AcpPermissionRequest): AcpTranslation {
    const call = request.toolCall;
    const events = this.toolUpdate(call);
    const { toolName, toolInput } = toolShape(call);
    const opened = this.open.get(call.toolCallId);
    // Card and ask find each other by name, so a changed shape re-announces the same card. Never a question card: it would lose its buttons.
    if (opened && opened.toolName !== toolName && !this.asked.has(opened.toolUseId)) { opened.toolName = toolName; events.push(this.event('tool-use', { toolUseId: opened.toolUseId, toolName, toolInput })); }
    const checkAs = checkedAs(call, toolName);
    this.permissionAsked.add(opened?.toolUseId ?? call.toolCallId);
    const ask: AgyPermissionAsk = {
      requestId: askId(requestId), toolUseId: opened?.toolUseId ?? call.toolCallId, toolName,
      toolInput: { ...toolInput, ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}) }, shownInput: toolInput,
      ...(checkAs ? { checkAs } : {}),
      options: request.options ?? [], call, ...(request._meta !== undefined ? { meta: request._meta } : {}),
    };
    return { events, side: [{ kind: 'permission', ask }] };
  }

  /** `elicitation/create`: attaches to the `ask_question` call it names, or the only one waiting; otherwise gets its own card rather
   *  than borrow another tool's. */
  questionRequest(requestId: string | number, toolCallId: string | undefined, fields: AgyQuestionField[]): { events: TranscriptEvent[]; ask: AgyQuestionAsk } {
    const { events, toolUseId, toolInput } = this.questionCard(toolCallId, cardQuestions(fields));
    return { events, ask: { requestId: askId(requestId), toolUseId, fields, toolInput } };
  }

  /** A question we could not draw, as a finished card (a side note would not be saved or replayed). */
  questionSkipped(toolCallId: string | undefined, questions: AgyCardQuestion[], shown: string): AcpTranslation {
    const { events, toolUseId } = this.questionCard(toolCallId, questions);
    return { events: [...events, ...this.questionSettled(toolUseId, shown, true).events], side: [] };
  }

  private questionCard(toolCallId: string | undefined, questions: AgyCardQuestion[]): { events: TranscriptEvent[]; toolUseId: string; toolInput: AgyQuestionAsk['toolInput'] } {
    // Not `after`: a finished card's buttons cannot be pressed.
    const waiting = [...this.open.values()].filter((t) => t.toolName === QUESTION_TOOL && !t.after && !this.asked.has(t.toolUseId));
    const call = toolCallId ? waiting.find((t) => t.toolUseId === toolCallId) : waiting.length === 1 ? waiting[0] : undefined;
    const toolUseId = call?.toolUseId ?? (toolCallId && !this.known.has(toolCallId) ? toolCallId : `question-${this.newUuid()}`);
    this.asked.add(toolUseId);
    if (call) return { events: [], toolUseId, toolInput: { questions } };
    // The screen finds a question card by its input, so it must be unique.
    const toolInput = { questions, ...(waiting.length ? { card: toolUseId } : {}) };
    this.known.add(toolUseId);
    this.open.set(toolUseId, { toolUseId, toolName: QUESTION_TOOL, command: '' });
    return { events: [this.event('tool-use', { toolUseId, toolName: QUESTION_TOOL, toolInput })], toolUseId, toolInput };
  }

  /** Finishes the card with the answer: agy's `completed` carries no text and never arrives after a closed chat. */
  questionSettled(toolUseId: string, shown: string, isError: boolean): AcpTranslation {
    // A question can name another tool's call, which is still running.
    if (this.open.get(toolUseId)?.toolName !== QUESTION_TOOL) return EMPTY;
    this.open.delete(toolUseId);
    return { events: [this.event('tool-result', { toolUseId, toolName: QUESTION_TOOL, toolResult: shown, isError })], side: [] };
  }

  private cardIdFor(call: AcpToolCallFields): string {
    if (call.name !== 'update_steps') return call.toolCallId;
    const known = this.stepsCalls.get(call.toolCallId);
    if (known) return known;
    this.stepsCard ??= call.toolCallId;
    this.stepsCalls.set(call.toolCallId, this.stepsCard);
    return this.stepsCard;
  }

  private toolUpdate(call: AcpToolCallFields): TranscriptEvent[] {
    const id = call.toolCallId;
    if (typeof id !== 'string' || id === '') return [];
    const events: TranscriptEvent[] = [];
    if (!this.known.has(id)) {
      this.known.add(id);
      const { toolName, toolInput } = planCard(call) ?? this.ownRead(call) ?? toolShape(call);
      const toolUseId = this.cardIdFor(call);
      this.open.set(id, { toolUseId, toolName, command: toolName === 'Bash' ? String(toolInput.command) : '' });
      events.push(this.event('tool-use', { toolUseId, toolName, toolInput }));
    }
    const opened = this.open.get(id);
    if (!opened) return events;
    if (call.status) opened.status = call.status;
    if (call.status === 'completed' || call.status === 'failed') {
      events.push(...this.finish(opened, call));
      // On Stop agy first says only "failed" and explains a moment later.
      if (call.status === 'failed' && !resultText(call) && !opened.ended) { if (opened.after === 'background') opened.ended = true; else opened.after = 'closed'; }
      else this.open.delete(id);
    }
    return events;
  }

  /** A read of agy's own files gets its own name, so it is not counted as "Read N files" or listed in Session files. Approvals always
   *  show the real shape. */
  private ownRead(call: AcpToolCallFields): { toolName: string; toolInput: Record<string, unknown> } | null {
    const read = toolShape(call);
    return read.toolName === 'Read' && this.options.ownFile?.(String(read.toolInput.file_path)) ? { toolName: OWN_FILES_TOOL, toolInput: read.toolInput } : null;
  }

  private finish(tool: OpenTool, call: AcpToolCallFields): TranscriptEvent[] {
    const { toolUseId, toolName } = tool;
    const failed = call.status === 'failed';
    const diff = diffOf(call);
    const said = resultText(call);
    const output = toolName === 'Bash' ? commandOutput(said, call.rawOutput, tool.command) : { text: said, exitCode: undefined };
    const { exitCode } = output;
    // agy's text for an unanswered approval is written for the model; nothing ran, so replace it.
    const text = failed && this.permissionAsked.has(toolUseId) && typeof call.rawOutput === 'string' && UNANSWERED.test(call.rawOutput) ? AGY_NO_ANSWER : output.text;
    if (tool.after === 'background') {
      // How a background command itself ended. A wordless failure is a command agy ended on Stop.
      const status = wasTerminated(text) || (failed && !text) ? 'stopped' : failed || exitCode ? 'failed' : 'completed';
      return [
        ...(text ? [this.event('tool-result', { toolUseId, toolName, toolResult: text, isError: false })] : []),
        this.backgroundEnd(toolUseId, status, exitCode),
      ];
    }
    const image = failed ? null : savedImagePath(call, said);
    const result = this.event('tool-result', {
      toolUseId, toolName, toolResult: text || (diff ? `Wrote ${diff.path}` : ''),
      // agy says "completed" for a command that ran and failed.
      isError: failed || (exitCode !== undefined && exitCode !== 0),
      ...(diff ? { structuredPatch: changedLines(typeof diff.oldText === 'string' ? diff.oldText : undefined, diff.newText, diff.path) } : {}),
    });
    if (!image) return [result];
    // SendUserFile is the app's card for a made file.
    const sentId = `${toolUseId}:image`;
    return [result,
      this.event('tool-use', { toolUseId: sentId, toolName: 'SendUserFile', toolInput: { files: [image] } }),
      this.event('tool-result', { toolUseId: sentId, toolName: 'SendUserFile', toolResult: 'Image saved.', isError: false })];
  }

  private backgroundEnd(toolUseId: string, status: 'completed' | 'failed' | 'stopped', exitCode?: number): TranscriptEvent {
    return this.event('background-task', { toolUseId, backgroundTask: { taskIds: [toolUseId], status, ...(exitCode !== undefined && exitCode >= 0 ? { exitCode } : {}) } });
  }

  /** A turn ended with tools open (the chat would mark them failed): an `in_progress` command is really running and gets the
   *  background shape; anything else is closed as having no result. */
  private settleOpenTools(): TranscriptEvent[] {
    const out: TranscriptEvent[] = [];
    for (const tool of this.open.values()) {
      if (tool.after) continue;
      const running = tool.toolName === 'Bash' && tool.status === 'in_progress';
      tool.after = running ? 'background' : 'closed';
      out.push(this.event('tool-result', {
        toolUseId: tool.toolUseId, toolName: tool.toolName, isError: false,
        toolResult: running ? '' : 'The turn ended before this step reported a result.', ...(running ? { backgroundTaskId: tool.toolUseId } : {}),
      }));
    }
    return out;
  }

  /** Close the running turn's tools so nothing spins. */
  private failOpenTools(message: string): TranscriptEvent[] {
    const out: TranscriptEvent[] = [];
    for (const [id, tool] of this.open) {
      if (tool.after) continue; // already answered; see `after`
      this.open.delete(id);
      out.push(this.event('tool-result', { toolUseId: tool.toolUseId, toolName: tool.toolName, toolResult: message, isError: true }));
    }
    return out;
  }

  /** agy is gone, so nothing will report on background commands. The wording must not claim they ended: one can outlive agy. */
  stopBackground(): TranscriptEvent[] {
    const out: TranscriptEvent[] = [];
    for (const [id, tool] of this.open) {
      if (tool.after !== 'background') continue;
      this.open.delete(id);
      if (tool.ended) continue; // agy had already reported it
      out.push(this.event('tool-result', { toolUseId: tool.toolUseId, toolName: tool.toolName, toolResult: 'Antigravity closed while this command was running.', isError: false }),
        this.backgroundEnd(tool.toolUseId, 'stopped'));
    }
    return out;
  }
}
