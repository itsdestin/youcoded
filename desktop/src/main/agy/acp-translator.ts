// Pure ACP -> TranscriptEvent translation (investigation 03-the-map.md §5, checked against the recordings in
// tests/fixtures/agy-acp/). No I/O, no process, no clock of its own: ids and time are injected so tests are exact.
//
// Two outputs, deliberately separate:
//   events — what the chat timeline draws (the existing TranscriptEvent union; no new event types).
//   side   — everything ACP says that is NOT a transcript line (title, usage, command list, mode, plan,
//            permission asks); the host and manager route these to the naming, status bar, drawer and card paths.
import { randomUUID } from 'node:crypto';
import type { TranscriptEvent, TranscriptUsage } from '../../shared/types';
import { AGY_SIGN_IN_REQUIRED } from '../../shared/agy-errors';
import { AGY_NO_ANSWER } from '../../shared/agy-subagent-words';
import type { AgySideUpdate } from '../../shared/agy-side-update';
import {
  AgyProcessError, agentWords, isRecord, isSignedOut,
  type AcpCommand, type AcpContentBlock, type AcpPermissionOption, type AcpPermissionOutcome, type AcpPermissionRequest,
  type AcpPlanEntry, type AcpPromptResult, type AcpSessionNotification, type AcpToolCallFields, type AcpToolContent, type AcpTurnUsage,
} from './acp-types';
import { changedLines } from './changed-lines';
import { QUESTION_TOOL, cardQuestions, type AgyCardQuestion, type AgyQuestionAsk, type AgyQuestionField } from './questions';
import { planCard } from './plan-file';
import { commandOutput, namedToolShape, rawInputOf, savedImagePath, unknownToolShape, wasTerminated, withOthers } from './tool-shapes';

/** agy's own words when it gave up waiting for an answer to an approval (seen on 1.6.0: "... timed out waiting for user response after 60s"). */
// WHY anchored, and read from agy's own `rawOutput` only: a command's output that quotes these words ran, and must not be called "Not run".
const UNANSWERED = /^permission check failed\b[\s\S]*timed out waiting for user response/i;

/** A permission ask, normalised for the card. The options are agy's own and must be shown verbatim (they state scope). */
interface AgyPermissionAsk {
  /** Our id for the card: `agy-` + the JSON-RPC request id, so it cannot collide with a native broker id. */
  requestId: string;
  toolUseId: string;
  toolName: string;
  /** `shownInput` plus agy's untouched arguments as `rawInput`: what the safety checks read. */
  toolInput: Record<string, unknown>;
  /** What the card shows: exactly the input the tool card itself was given, so the two bind to one card and nothing internal is on it. */
  shownInput: Record<string, unknown>;
  /** What the safety checks judge instead of `toolName`/`toolInput`, for a file tool drawn raw. */
  checkAs?: { toolName: string; toolInput: Record<string, unknown> };
  options: AcpPermissionOption[];
  /** agy's own message, unreworded: what decides whether an "Always allow" may cover it (grants.ts). */
  call: AcpToolCallFields;
  meta?: unknown;
}

type TranslatedSide =
  | Extract<AgySideUpdate, { kind: 'usage' | 'commands' | 'mode' | 'plan' }>
  | { kind: 'title'; title: string }
  | { kind: 'permission'; ask: AgyPermissionAsk }
  /** An update kind this build does not know. Carried (never dropped silently, never crashed on) so drift is visible. */
  | { kind: 'unknown'; updateKind: string }
  /** A part of a reply, thought or tool result that is not text (a picture, a sound, a link to a file): not drawn, so noted in the log by type. */
  | { kind: 'unshown'; updateKind: string; blockType: string };

export interface AcpTranslation { events: TranscriptEvent[]; side: TranslatedSide[] }

export interface TranslatorOptions {
  /** The YouCoded session id the events belong to. */
  sessionId: string;
  /** Model name stamped on turn-complete when known. */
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
  /** 'background': its turn ended and it runs on. 'closed': the card was closed without a real result; a late one still fills it in. */
  after?: 'background' | 'closed';
}

/** The card's heading, as for every tool with no card of its own (tool-shapes.ts PLAIN_NAMES). Also in the renderer's tool-group-summary.ts. */
const OWN_FILES_TOOL = 'Looked in its own files';

const EMPTY: AcpTranslation = { events: [], side: [] };

/** Text of a content block, or '' for a kind we cannot show as text (image, audio, unknown). */
function blockText(block: AcpContentBlock | undefined): string {
  return block && block.type === 'text' && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '';
}

/**
 * The parts of an update that blockText drops, as log notes, by type only (never their content). WHY: agy may start sending pictures or
 * files in a reply; the plan's rule is that nothing it sends vanishes without a trace. No recording holds such a part yet.
 */
function unshownParts(updateKind: string, blocks: Array<AcpContentBlock | undefined>): TranslatedSide[] {
  return blocks.filter((b) => b && b.type !== 'text').map((b) => ({ kind: 'unshown', updateKind, blockType: String(b!.type) }));
}

function str(value: unknown): string | undefined { return typeof value === 'string' && value !== '' ? value : undefined; }

function diffOf(call: AcpToolCallFields): Extract<AcpToolContent, { type: 'diff' }> | undefined {
  return (call.content ?? []).find((c): c is Extract<AcpToolContent, { type: 'diff' }> => c.type === 'diff' && typeof (c as { path?: unknown }).path === 'string');
}

/**
 * `Edits`, the several-changes form of `edit_file` (recorded: many-tools), as Claude Code writes the same thing. Null when any entry is
 * not a plain change: the card then stays raw. `whole` = the changes say all of it; if not, the list itself is shown as well.
 */
function severalEdits(list: unknown): { edits: Array<{ old_string: string; new_string: string }>; whole: boolean } | null {
  if (!Array.isArray(list) || !list.length) return null;
  const edits = list.map((e) => (isRecord(e) && typeof e.Target === 'string' && typeof e.Replacement === 'string' ? { old_string: e.Target, new_string: e.Replacement } : null));
  if (!edits.every((e) => e !== null)) return null;
  // WHY raw when a change may name a file of its own (not seen so far): it would be drawn, and checked, as a change to the call's file.
  if (list.some((e) => Object.keys(e as object).some((key) => /path|file|uri|url|folder|dir/i.test(key)))) return null;
  return { edits, whole: list.every((e) => Object.keys(e as object).every((key) => key === 'Target' || key === 'Replacement')) };
}

/**
 * agy's `StartLine`/`EndLine` (1-based, both lines included; recorded 1.6.0) as a Read's `offset`/`limit`. Null when either is there but is
 * not a whole number of 1 or more, or the end is before the start: the card then lists them as they came.
 */
function lineRange(start: unknown, end: unknown): { offset: number; limit?: number } | null {
  const line = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
  if ((start !== undefined && !line(start)) || (end !== undefined && !line(end)) || (start === undefined && end === undefined)) return null;
  const from = (start as number | undefined) ?? 1;
  if (end === undefined) return { offset: from };
  return (end as number) < from ? null : { offset: from, limit: (end as number) - from + 1 };
}

/**
 * Name and input in the vocabulary our tool cards already draw: tools known by name first (tool-shapes.ts), then by ACP `kind`.
 * Anything else, and any call whose one telling argument is missing, keeps agy's tool name and raw arguments: an approval must
 * never show an empty command, page or file.
 */
export function toolShape(call: AcpToolCallFields): { toolName: string; toolInput: Record<string, unknown> } {
  const named = namedToolShape(call);
  if (named) return named;
  const raw = rawInputOf(call);
  /** The first of these keys that holds text. */
  const pick = (...keys: string[]): { key: string; value: string } | undefined => {
    const key = keys.find((k) => str(raw[k]) !== undefined);
    return key === undefined ? undefined : { key, value: raw[key] as string };
  };
  // WHY a tool with no name at all still goes by kind: nothing contradicts it. A name we do not know does.
  const isOneOf = (...names: string[]): boolean => call.name === undefined || names.includes(call.name);
  switch (call.kind) {
    case 'execute': {
      // WHY never the title: it is agy's label for the step, not the command. A permission subject built from it could be saved as an
      // "Always allow" rule and later approve a different command.
      const command = pick('CommandLine', 'command');
      if (!command) return unknownToolShape(call);
      const description = str(raw.toolSummary);
      // WHY still a command card for a runner we do not know: the removal and secret-file checks read it. The runner's name is shown with it.
      const also = isOneOf('run_command') ? {} : { Tool: call.name };
      // WHY run_in_background: agy's "keeps running" flag is what the app's background-command cards already read.
      return { toolName: 'Bash', toolInput: withOthers(call, [command.key], { command: command.value, ...(description ? { description } : {}), ...(raw.IsDaemon === true ? { run_in_background: true } : {}) }, also) };
    }
    case 'edit': {
      // WHY only these two names with all their arguments: "creating" or "editing" on an approval is a statement about what will happen.
      // For any other tool (one that deletes, say) it would be a guess.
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
      // WHY as Claude Code's offset/limit: the Read card already words those on its heading ("lines 1-300"), so agy's range reads the
      // same and never lands in "Also sent" as {"EndLine": 300, "StartLine": 1} (owner's dev window, 2026-12-18).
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

/**
 * What the folder and secret-file checks judge when the card itself is drawn raw: a tool that edits or reads is judged by its path
 * whatever it is called, and one that names no path counts as outside the folder.
 */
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
  // WHY added up: agy's input leaves the cached part out (in 117 of 117 recorded turns its total is input + output + cached reads), while
  // `inputTokens` means the WHOLE prompt everywhere in the app (transcript-watcher.ts does the same for Claude Code).
  return {
    inputTokens: (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0),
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
  /** Steps agy asked permission for. WHY: only such a step can have gone unanswered (finish). */
  private readonly permissionAsked = new Set<string>();
  /** This turn's task list: every `update_steps` call of a turn redraws one card (its first call's id), not a new card each time. */
  private stepsCard: string | null = null;
  private readonly stepsCalls = new Map<string, string>();
  private inFlight = 0;
  private exitReported = false;
  private turn = 0;
  private readonly now: () => number;
  private readonly newUuid: () => string;

  /** A live model switch: later turn-complete events carry the new model's id. Undefined (a refused family with no report of agy's own,
   *  host.reopen) stamps no model rather than one agy did not use. */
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
      // WHY not the background commands of earlier turns: nothing on record shows Stop ending those, and a card that says "stopped"
      // about a server still running is worse than one that waits for agy's own report.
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

  /**
   * The answer to the `/compact` prompt YouCoded itself sent. Measured on the real agy: a plain /compact streams nothing, /compact with
   * instructions also writes a short reply. `spoke` = something was shown, so the turn needs its normal ending; a silent one gets none (an
   * empty reply would be drawn). The saved `compact-summary` line is what every screen draws the "compacted" marker from.
   * WHY no size in it: agy's number after a compaction is what the summarising call used, not what the conversation now holds.
   */
  endCompaction(result: AcpPromptResult, operationId: string, spoke: boolean): AcpTranslation {
    const closing = spoke ? this.endPrompt(result) : EMPTY;
    if (!spoke) this.inFlight = Math.max(0, this.inFlight - 1);
    if (result.stopReason !== 'end_turn') return closing; // stopped, or ended early: nothing was compacted
    // WHY the bill rides only one of the two lines: both are added to the chat's totals.
    const usage = spoke ? undefined : toUsage(result.usage);
    return { events: [...closing.events, this.event('compact-summary', { operationId, ...(usage ? { usage } : {}) })], side: closing.side };
  }

  /** The `/compact` prompt failed. Silent unless something was already on screen: the failure itself is told by the compact card. */
  compactionFailed(error: unknown, spoke: boolean): AcpTranslation {
    if (spoke) return this.promptFailed(error);
    this.inFlight = Math.max(0, this.inFlight - 1);
    return EMPTY;
  }

  /** The person cleared the conversation: the saved line every screen resets the chat from. */
  cleared(): AcpTranslation { return { events: [this.event('context-clear', {})], side: [] }; }

  /**
   * A failed `session/prompt`. Never guesses a cause: states what agy said.
   * WHO CALLS WHAT (the host): call this for the prompt's rejection, and `processExited` from the client's 'exit'
   * event. They can both fire for one crash (the client rejects the pending prompt with an AgyProcessError AND emits
   * 'exit'); that is safe — a rejection that is an AgyProcessError returns nothing here, because `processExited` is the
   * ONE place that reports a dead process, so the user sees a single session-error line however the host wires it.
   */
  promptFailed(error: unknown): AcpTranslation {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (error instanceof AgyProcessError) return EMPTY;
    const failed = this.failOpenTools('This step did not finish.');
    return { events: [...failed, ...this.refusal(error).events], side: [] };
  }

  /** agy refused something. WHY a code for signed out: the chat's card then offers the sign-in itself. Anything else is agy's own words. */
  refusal(error: unknown): AcpTranslation {
    const data = isSignedOut(error) ? { text: 'Antigravity says you are not signed in.', errorCode: AGY_SIGN_IN_REQUIRED }
      : { text: `Antigravity reported an error: ${agentWords(error)}` };
    return { events: [this.event('session-error', data)], side: [] };
  }

  /** A message could not be sent because the chat's folder is gone; the words name it. */
  folderMissing(words: string): AcpTranslation { return { events: [this.event('session-error', { text: words })], side: [] }; }

  /**
   * A mid-turn steer that agy refused (e.g. -32603 "waiting for a permission or question answer"). The turn it tried to join is
   * still running and will finish normally, so unlike `promptFailed` this closes nothing and reports no error: it only forgets the prompt.
   */
  steerRejected(): void { this.inFlight = Math.max(0, this.inFlight - 1); }

  /** agy refused the model or effort level the chat was set to on resume. Not fatal: the chat opens on agy's own settings, and the person is told once.
   *  WHY "model or effort level": this also fires when only the level was refused; Destin approved this wording (walkthrough round 5, 2026-12-21). */
  modelRefused(reason: string): AcpTranslation {
    return { events: [this.event('session-error', { text: `Antigravity could not use the model or effort level you chose for this chat (${reason.slice(0, 200)}), so it is using its own settings.` })], side: [] };
  }

  /** The `agy acp` process ended (crash, spawn failure or otherwise). Reports once per translator (one per chat/process); see `promptFailed`. */
  processExited(info: { code: number | null; signal: NodeJS.Signals | null }): AcpTranslation {
    if (this.exitReported) return EMPTY;
    this.exitReported = true;
    this.inFlight = 0;
    // WHY no signal name: "SIGKILL" tells a person nothing (the host logs it). A code at least can be looked up or reported.
    // WHY not 0: it means "ended normally", which next to "unexpectedly" reads as a contradiction and helps no one.
    const how = info.code !== null && info.code !== 0 ? ` (exit code ${info.code})` : '';
    return { events: [...this.failOpenTools('Antigravity stopped before this step finished.'), ...this.stopBackground(), this.event('session-error', { text: `Antigravity stopped unexpectedly${how}. Send again to continue this chat.` })], side: [] };
  }

  /** One `session/update` notification. */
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
        // WHY a prefix: a thought and the reply it precedes can carry the same step id; one part id would merge them.
        const partId = `thought:${str((u as { messageId?: unknown }).messageId) ?? this.turn}`;
        return { events: [this.event('assistant-thinking', { text, partId })], side: [] };
      }
      case 'user_message_chunk': {
        // Only seen while replaying a loaded conversation; live user messages are emitted by us at send time.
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
    const call = request.toolCall;
    const events = this.toolUpdate(call);
    const { toolName, toolInput } = toolShape(call);
    const opened = this.open.get(call.toolCallId);
    // WHY re-announced when the name changed: the card and the ask find each other by name. If the arguments only arrived with the
    // ask (not seen in a recording), the same card takes the new shape instead of a second one appearing beside it.
    // WHY never a card already asking a question: its buttons answer that question, and renaming it would take them away.
    if (opened && opened.toolName !== toolName && !this.asked.has(opened.toolUseId)) { opened.toolName = toolName; events.push(this.event('tool-use', { toolUseId: opened.toolUseId, toolName, toolInput })); }
    const checkAs = checkedAs(call, toolName);
    this.permissionAsked.add(opened?.toolUseId ?? call.toolCallId);
    const ask: AgyPermissionAsk = {
      requestId: `agy:${this.options.sessionId}:${requestId}`, toolUseId: opened?.toolUseId ?? call.toolCallId, toolName,
      toolInput: { ...toolInput, ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}) }, shownInput: toolInput,
      ...(checkAs ? { checkAs } : {}),
      options: request.options ?? [], call, ...(request._meta !== undefined ? { meta: request._meta } : {}),
    };
    return { events, side: [{ kind: 'permission', ask }] };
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
    // WHY not `after`: that card was already closed at the end of its turn, and buttons on a finished card could never be pressed.
    const waiting = [...this.open.values()].filter((t) => t.toolName === QUESTION_TOOL && !t.after && !this.asked.has(t.toolUseId));
    const call = toolCallId ? waiting.find((t) => t.toolUseId === toolCallId) : waiting.length === 1 ? waiting[0] : undefined;
    const toolUseId = call?.toolUseId ?? (toolCallId && !this.known.has(toolCallId) ? toolCallId : `question-${this.newUuid()}`);
    this.asked.add(toolUseId);
    if (call) return { events: [], toolUseId, toolInput: { questions } };
    // WHY `card`: the screen finds a question's card by its input, so with other question cards open this one must not read the same as any of them.
    const toolInput = { questions, ...(waiting.length ? { card: toolUseId } : {}) };
    this.known.add(toolUseId);
    this.open.set(toolUseId, { toolUseId, toolName: QUESTION_TOOL, command: '' });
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
      // WHY kept when it failed without a word: on Stop, agy first says only "failed" and tells what happened a moment later (recorded:
      // cancel.jsonl). The later message fills in the card.
      if (call.status === 'failed' && !resultText(call) && !opened.ended) { if (opened.after === 'background') opened.ended = true; else opened.after = 'closed'; }
      else this.open.delete(id);
    }
    return events;
  }

  /**
   * A read of Antigravity's own files. WHY a name of its own: `Read` is what "Read N files" counts and what Session files lists.
   * WHY not for an approval (permissionRequest goes by toolShape alone): what the person is asked to allow is always shown as it is.
   */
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
    // WHY replaced: agy 1.6.0 fails a step whose approval nobody answered within 60 s, in a long technical paragraph meant for the model
    // (recording v160-sub-timeout). The person is told plainly that the time ran out; nothing ran, so there is no output to lose.
    const text = failed && this.permissionAsked.has(toolUseId) && typeof call.rawOutput === 'string' && UNANSWERED.test(call.rawOutput) ? AGY_NO_ANSWER : output.text;
    if (tool.after === 'background') {
      // The launch was already answered at the end of its turn; this is how the command itself ended.
      // WHY a wordless failure is "stopped": that is all agy says at first about a command it ended on Stop; one that failed by itself has a code.
      const status = wasTerminated(text) || (failed && !text) ? 'stopped' : failed || exitCode ? 'failed' : 'completed';
      return [
        ...(text ? [this.event('tool-result', { toolUseId, toolName, toolResult: text, isError: false })] : []),
        this.backgroundEnd(toolUseId, status, exitCode),
      ];
    }
    const image = failed ? null : savedImagePath(call, said);
    const result = this.event('tool-result', {
      toolUseId, toolName, toolResult: text || (diff ? `Wrote ${diff.path}` : ''),
      // WHY the exit code too: agy calls a command that ran "completed" even when it failed.
      isError: failed || (exitCode !== undefined && exitCode !== 0),
      ...(diff ? { structuredPatch: changedLines(typeof diff.oldText === 'string' ? diff.oldText : undefined, diff.newText, diff.path) } : {}),
    });
    if (!image) return [result];
    // WHY a SendUserFile pair: that is the app's card for a file made for the person, and it draws a picture as a picture.
    const sentId = `${toolUseId}:image`;
    return [result,
      this.event('tool-use', { toolUseId: sentId, toolName: 'SendUserFile', toolInput: { files: [image] } }),
      this.event('tool-result', { toolUseId: sentId, toolName: 'SendUserFile', toolResult: 'Image saved.', isError: false })];
  }

  private backgroundEnd(toolUseId: string, status: 'completed' | 'failed' | 'stopped', exitCode?: number): TranscriptEvent {
    return this.event('background-task', { toolUseId, backgroundTask: { taskIds: [toolUseId], status, ...(exitCode !== undefined && exitCode >= 0 ? { exitCode } : {}) } });
  }

  /**
   * A turn ended by itself with tools still open. WHY each one is settled: the chat marks an open card of a finished turn as failed.
   *  - a command agy still reports as `in_progress`: it IS running, so it gets the app's background shape.
   *  - anything else (a question agy never raised stays `pending` for good): closed with what is known, which is only that no result came.
   */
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

  /** Close every tool of the running turn as an error so nothing keeps spinning after a cancel, failure or crash. */
  private failOpenTools(message: string): TranscriptEvent[] {
    const out: TranscriptEvent[] = [];
    for (const [id, tool] of this.open) {
      if (tool.after) continue; // already answered; see `after`
      this.open.delete(id);
      out.push(this.event('tool-result', { toolUseId: tool.toolUseId, toolName: tool.toolName, toolResult: message, isError: true }));
    }
    return out;
  }

  /** The agy process is gone (it ended, or the chat was closed), and nothing will report on its background commands any more.
   *  WHY the words do not say a command ended: one in a terminal session of its own can outlive agy, and nobody checks. Never for Stop: see endPrompt. */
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
