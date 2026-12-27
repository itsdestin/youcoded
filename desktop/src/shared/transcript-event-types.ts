// Transcript event types: payload types, one interface per event type, and the `TranscriptEvent` union keyed on `type`.
// types.ts re-exports all of it.
import type { TranscriptEventType, InjectedMeta, StructuredPatchHunk, CcBackgroundRun } from './types';

/** Token and cache usage on transcript events. Named so producers need not reach back through TranscriptEvent['data'],
 *  which does not compile once `data` is a union. */
export interface TranscriptUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Native only: thinking tokens, a SUBSET of outputTokens (never added to it). */
  reasoningTokens?: number;
  /** Native runtime only: output tokens / stream seconds. CC never reports this. */
  tokensPerSecond?: number;
  /** Native only: the session's REAL context window, so the StatusBar can compute context %. CC omits it. */
  contextLength?: number | null;
  /** Native runtime only: tokens OCCUPYING the window after this turn — the
   *  last step's prompt plus its output. Distinct from inputTokens, which
   *  sums every step and therefore re-counts the history once per step. */
  contextUsedTokens?: number;
  /** Transient native progress only: no legacy in+out context fallback.
   *  Not set on completed turns (including old transcript records). */
  liveProgress?: true;
  /** Native only: this turn followed something the harness did to the prompt prefix (prune, compaction, model swap), so a
   *  low cache read is expected. */
  expectedRebuild?: boolean;
  /** Native only: USD for THIS turn at the model that ran it. `null` = no published price; absent = no pricing information
   *  (a Claude Code turn). The renderer sums, never multiplies. */
  costUsd?: number | null;
  /** Native only, on a turn that stopped at the spending pause: the estimated USD that reply had spent, helpers
   *  included. */
  spendPausedUsd?: number;
  /** Native only: a model that costs nothing (local, or a zero rate). NOT `costUsd: null` ("metered, no published rate"):
   *  the status bar words them differently and only main knows the provider type. */
  free?: boolean;
  /** Native only: the USD the PROVIDER charged (today only OpenRouter-shaped ones report it). Absent = told nothing, never
   *  $0; a reported 0 is kept. Present only when every step reported one, so it covers the same steps as `costUsd`.
   *  Diagnostic: main logs a gap; no UI reads it. */
  providerCostUsd?: number;
  /** Native, OpenRouter only: the companies that served this turn's requests, to match cache misses to a change. Diagnostic;
   *  holds no chat content. */
  servedBy?: string[];
}

/** A portable compaction checkpoint (see `compact-summary`): references cite persisted parts, never copied text. */
interface CompactionRecord {
  v: 1;
  generation: number;
  sourceRevision: number;
  /** Hash of the source transcript plus the claimed cut; no copied text. */
  sourceDigest?: string;
  resumeFrom: { eventUuid: string; anchorUuid: string; type: TranscriptEventType; partId?: string; start: number; end: number };
  coveredThrough: { eventUuid: string; anchorUuid: string; type: TranscriptEventType; partId?: string; start: number; end: number };
}

/** A `background-task` event's payload: which task(s) ended and how. `taskIds` is a list because Claude Code reports several orphaned commands in one notice on resume. */
interface BackgroundTaskEnd { taskIds: string[]; status: Exclude<CcBackgroundRun['status'], 'running'>; summary?: string; result?: string; ending?: CcBackgroundRun['ending']; /** A Bash command's exit code, read from the notice's summary text ("…failed with exit code 144") — Claude Code writes it nowhere else. */ exitCode?: number }

/** One coalesced-part UUID/range witness (see `assistant-text`.deltaReferences). */
interface DeltaRef { eventUuid: string; start: number; end: number }

/** `reason`: set when the wait is a provider-error retry (the classifier's code), not a silent stream. */
interface StallWarning { retryInMs: number; willRetry: boolean; reason?: string }

interface PromptProcessing { promptTokens: number; budgetMs: number; source?: 'prompt' | 'tool-output'; processed?: number; cached?: number; etaMs?: number | null; timeMs?: number }

interface ToolPreparing { toolCallId: string; toolName: string; chars: number; cleared?: boolean }

// --- Transcript event payloads, one shape per event type ---
//
// A union keyed on `type`, so producers and consumers are checked per type. Fields only some producers set (Claude Code,
// native, Kotlin's subset) stay optional.

/** Stamped by the subagent watchers onto the events a specialist's own JSONL
 *  produces, so the reducer can thread them under the Agent card that started
 *  the specialist. Absent on every top-level event. */
interface SubagentStamp {
  /** The parent Agent tool_use this subagent's work threads into. */
  parentAgentToolUseId?: string;
  /** Stable subagent ID — matches the filename agent-<agentId>.jsonl on disk. */
  agentId?: string;
}

/** Native streaming parts: deltas of one part share a `partId` and are merged
 *  in the reducer and coalesced in the session store. */
interface StreamPart {
  /** Streaming-part id used to merge chunks; emitted by the native harness, not CC's watcher. */
  partId?: string;
  /** Persisted coalesced-part UUID/range witness; no duplicate text or private metadata. */
  deltaReferences?: DeltaRef[];
}

interface UserMessageData extends SubagentStamp {
  text: string;
  /** A slash command read from its command tags. The chat starts no turn for
   *  it, because many commands get no reply. */
  slashCommand?: boolean;
  /** Claude Code queue: files the person attached, read back off the message's "Attached:" lines (shared/claude-queue-wire.ts). */
  attachedFiles?: string[];
  /** user-message of a built-in or Antigravity chat: the typing screen's id for this send. */
  sendId?: string;
  /** Native: absolute composer attachment paths, persisted so resume can
   *  re-read the pixels (events carry no binary). #290 follow-up fix 2. */
  attachments?: string[];
  /** Native: the paths the MODEL was given, parallel to `attachments` (a downscaled copy where the original was over the
   *  provider's limits). Present only when one differs; `attachments` stays what the UI shows. */
  modelAttachments?: string[];
  /** Native: each downscaled picture's ORIGINAL size, parallel to `attachments`, so reopen writes the same
   *  "[image downscaled: …]" note without re-reading. */
  originalSizes?: Array<{ width: number; height: number } | null>;
  /**
   * A SYNTHETIC turn the host injected (a background specialist's report or failure), not something the user typed. The
   * chat draws a compact card, since the text is what the PARENT MODEL reads. Values: 'specialist-report',
   * 'shell-running' (a plain note), 'shell-complete'; a plain string so a new kind needs no schema change.
   */
  injected?: string;
  /** Structured companion to `injected`: who finished, what was asked, how it ended. */
  injectedMeta?: InjectedMeta;
  /** Byte offset of this JSONL line, stamped by the paged-history reader (transcript-page.ts); unused today. */
  offset?: number;
}

interface UserInterruptData extends SubagentStamp {
  /** Claude Code only. Distinguishes the two marker strings it writes:
   *  `[Request interrupted by user]` (plain) vs `... for tool use` (tool-use).
   *  The native runtime omits it, so it MUST stay optional. */
  kind?: 'plain' | 'tool-use';
  /** Native only: the abandoned turn's usage, when any tokens were measured. */
  usage?: TranscriptUsage;
}

interface AssistantTextData extends SubagentStamp, StreamPart {
  text: string;
  /** Model ID that wrote it (CC and Kotlin; the native runtime puts it on turn-complete). */
  model?: string;
  /** Claude Code only: the label it puts on a reply it wrote ITSELF (`isApiErrorMessage`). The chat draws the sign-in card
   *  from 'authentication_failed', never from the text. */
  apiError?: string;
}

interface ToolUseData extends SubagentStamp {
  toolUseId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

interface ToolResultData extends SubagentStamp {
  toolUseId: string;
  toolResult: string;
  isError: boolean;
  /** Native only: the tool's name (CC's result line does not carry it). */
  toolName?: string;
  /** Edit/MultiEdit tool-result payloads carry structuredPatch hunks. */
  structuredPatch?: StructuredPatchHunk[];
  /** Claude Code only: this call started work that keeps going in the
   *  background (an Agent's `agentId`, or a Bash command's `backgroundTaskId`),
   *  so the result is a launch receipt, not the outcome. The outcome arrives
   *  later as a 'background-task' event. */
  backgroundTaskId?: string;
  /** Claude Code Monitor only: `persistent`, so it runs until stopped or the session exits. */
  backgroundPersistent?: boolean;
  /** Claude Code TaskStop only: the task a SUCCESSFUL stop ended. TaskStop writes no <task-notification> for a Bash command,
   *  so this is the only signal. */
  stoppedTaskId?: string;
  /** Claude Code SendMessage only: the finished helper it resumed
   *  (`toolUseResult.resumedAgentId`) — that helper's card works again. */
  resumedTaskId?: string;
  /** Native only: absolute paths of images the tool delivered (Read on an
   *  image). Resume re-reads them; the UI may render a chip. */
  images?: string[];
  /** Model-facing name per `images` entry — the ORIGINAL basename for a prepared derivative. */
  imageLabels?: string[];
  /** Claude Code only: the JSONL line's OWN time (epoch ms; 0 = none). `timestamp` is stamped at PARSE time, so it cannot
   *  tell replayed history from a live result (deliverable-auto-open.ts reads this). */
  recordedAt?: number;
}

/**
 * Deliberately ONE variant with optional fields (the native emit surface is frozen on it). Each payload sets only:
 *   reasoning {text, partId} · heartbeat {} · {turnStarted} · {stallWarning} · {stalled} ·
 *   {promptProcessing} · {toolPreparing} · {dropPart} · {usageProgress}
 */
interface AssistantThinkingData extends SubagentStamp, StreamPart {
  text?: string;
  /** Native only: a turn began with no new message (Try again / Keep going), so screens have nothing else to start it from. */
  turnStarted?: true;
  /** Native only: a heartbeat saying no chunk arrived for STALL_WARNING_MS, shown as a countdown. `willRetry` = the step
   *  auto-retries when it ends. A heartbeat WITHOUT this clears the warning. */
  stallWarning?: StallWarning;
  /** Native root-turn measured, cumulative usage after a completed request.
   *  Transient, never a transcript line. Unlike turn-complete,
   *  contextUsedTokens is absent without a measured prompt. */
  usageProgress?: TranscriptUsage;
  /** Native only: the watchdog gave up and the turn is PARKED until a chunk or Retry/Stop. A bare `true`: the renderer
   *  stamps its own clock, so a remote client inherits no skew. */
  stalled?: true;
  /** With `stalled`: how long the stream had been silent. A duration, since a phone's clock may differ. */
  silentMs?: number;
  /** Native only: discard these streaming parts before a manual Retry, or the re-run APPENDS to the same bubble. The session
   *  store persists it as a tombstone. */
  dropPart?: { partIds: string[] };
  /** Native only: the step's stream opened, before any token. `budgetMs` = how long prefill may take before it is a stall. */
  promptProcessing?: PromptProcessing;
  /** Native only: a tool call's arguments are being generated. No text and no partId, so SessionStore.append drops it:
   *  partial arguments must never reach the JSONL. */
  toolPreparing?: ToolPreparing;
}

interface TurnCompleteData extends SubagentStamp {
  stopReason?: string;
  /** Model ID used for the completing turn (e.g. "claude-opus-4-7"). */
  model?: string;
  /** Anthropic API request id from the JSONL line's top-level `requestId`. */
  anthropicRequestId?: string;
  usage?: TranscriptUsage;
}

/** Claude Code only: what its own compaction boundary line recorded. */
export interface CompactBoundary {
  trigger: 'auto' | 'manual';
  tokensBefore?: number;
  tokensAfter?: number;
}

interface CompactSummaryData extends SubagentStamp {
  /** Claude Code only: present when the summary followed a boundary line, which proves a real compaction (typed or
   *  automatic). Absent on a summary with no boundary, which draws no divider by itself. */
  boundary?: CompactBoundary;
  /** Optional host operation correlation; absent on old/automatic summaries. Not a durable checkpoint identity. */
  operationId?: string;
  /** CC only: 0 = its JSONL timestamp was absent. Delivery time never proves a new operation. */
  sourceTimestamp?: number;
  /** The full text of the compaction summary, pre-stripped of system tags. The
   *  reducer attaches it to the SystemMarker so the user can click-to-expand. */
  summary?: string;
  /** Native only: a spontaneous compaction. Without it one would replace history and show NOTHING. */
  autoCompaction?: boolean;
  /** Native only: the user-message event opening the kept tail's turn (null =
   *  unknown). Its PRESENCE tells the renderer this compaction kept a tail. */
  retainedFromUuid?: string | null;
  /** Native only: tokens in the window after the rewrite, and before. Separate from `usage` (the summarize request's bill):
   *  re-based by the estimated size removed. `contextUsedBefore` is absent if never measured. */
  contextUsedAfter?: number;
  contextUsedBefore?: number;
  /** Native only: the summary call's OWN bill (a separate request). */
  usage?: TranscriptUsage;
  compactionRecord?: CompactionRecord;
}

/** Appended by the TRANSCRIPT_REPLAY handler, never parsed or persisted. Declared so a typo between producer and consumers
 *  cannot silently disable the orphan reap. */
interface ReplayCompleteData {
  /** Did main AFFIRM no work is in flight? Gates the orphan reap, so a re-docked mid-turn tool is not failed. CC says false. */
  sessionIdle: boolean;
}

interface SessionErrorData {
  /** The human-readable failure message. */
  text: string;
  /** Which known failure `text` is (e.g. 'openrouter-key-rejected'), so the
   *  error card can offer the one action that fixes it. Absent = show text as is. */
  errorCode?: string;
  /** What KIND of failure (main/providers/provider-failure.ts FailureKind:
   *  temporary | account | too-long | blocked | unknown), so the card offers the
   *  right way forward. Native only, optional: an older host sends none. */
  errorKind?: string;
  /** The model and provider type that failed. Native only, absent on older saves. */
  model?: string;
  providerType?: string;
  /** The abandoned turn's usage, when any tokens were measured. */
  usage?: TranscriptUsage;
}

interface ContextClearData {
  /** Tokens occupying the window once /clear landed (see CompactSummaryData.contextUsedAfter). Old lines are `{}`. */
  contextUsedAfter?: number;
}

interface ModelSwitchData extends SubagentStamp {
  /** The model the conversation is on from here: a Claude Code alias (`opus[1m]`) or a native provider model id. */
  model: string;
  /** Built-in chats: the provider of that model, so another device can continue the chat on the same one. */
  providerId?: string;
}

interface SkillInvokedData {
  /** The resolved, qualified id (wecoded-themes-plugin:theme-builder). */
  skillId: string;
  displayName: string;
  args?: string;
  /** The SKILL.md text that enters model history on rebuild; deliberately NOT rendered. */
  body: string;
  /** Lets the card open the real file in the artifact viewer. */
  skillPath?: string;
}

interface SubagentUsageData {
  /** The child's summed usage (with its own costUsd/free). */
  usage: TranscriptUsage;
  model: string;
  parentAgentToolUseId: string;
  agentId: string;
}

interface BackgroundTaskData extends SubagentStamp {
  /** The launching call, when Claude Code names it. */
  toolUseId?: string;
  backgroundTask: BackgroundTaskEnd;
}

interface PeerDeliveryData {
  /** SendMessage's `msg_id`, repeated by the notice. */
  msgId: string;
  state: import('./peer-delivery').PeerDeliveryState;
}

/** The one place each event type is tied to its payload. */
interface TranscriptDataMap {
  'user-message': UserMessageData;
  'user-interrupt': UserInterruptData;
  'assistant-text': AssistantTextData;
  'tool-use': ToolUseData;
  'tool-result': ToolResultData;
  'assistant-thinking': AssistantThinkingData;
  'turn-complete': TurnCompleteData;
  'compact-summary': CompactSummaryData;
  'replay-complete': ReplayCompleteData;
  'session-error': SessionErrorData;
  'context-clear': ContextClearData;
  'model-switch': ModelSwitchData;
  /** The chat moved between computers here (history only). */
  'chat-moved': { words: string };
  'skill-invoked': SkillInvokedData;
  'subagent-usage': SubagentUsageData;
  'background-task': BackgroundTaskData;
  'peer-delivery': PeerDeliveryData;
}

/** The payload for event type `T`. */
export type DataOf<T extends TranscriptEventType> = TranscriptDataMap[T];

/** The whole event for type `T`, for helpers that handle one kind. */
export type EventOf<T extends TranscriptEventType> = Extract<TranscriptEvent, { type: T }>;

/** Every event type as its own `{type, data}` member, so `switch (event.type)` narrows `data`. */
export type TranscriptEvent = {
  [K in TranscriptEventType]: {
    type: K;
    sessionId: string; // desktop session ID
    /** The JSONL line's uuid — used for deduplication */
    uuid: string;
    timestamp: number;
    data: TranscriptDataMap[K];
  };
}[TranscriptEventType];

/** The event types a specialist's own JSONL can produce; stamping a host-only type is a type error. */
type StampableEventType = Exclude<TranscriptEventType,
  'replay-complete' | 'session-error' | 'context-clear' | 'skill-invoked' | 'subagent-usage'>;
export type StampableEvent = EventOf<StampableEventType>;

/** Tags a specialist's event with its Agent call, as a COPY. ONE place, so SubagentWatcher and NativeSessionHost agree. */
export function stampSubagent<E extends StampableEvent>(event: E, parentAgentToolUseId: string, agentId: string): E {
  return { ...event, data: { ...event.data, parentAgentToolUseId, agentId } };
}

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** Every payload field, all optional, for DELIBERATELY type-blind readers (indexer, namer, store, eventText). */
export type LooseTranscriptData = Partial<UnionToIntersection<TranscriptDataMap[TranscriptEventType]>>;

/** Upcast a typed payload to the loose view. No cast: each member is a subtype. */
export function looseData(event: Pick<TranscriptEvent, 'data'>): LooseTranscriptData {
  // The view used on UNTRUSTED disk/wire lines, which may carry no `data`: read as no fields, since a throw would fail a
  // whole session resume.
  return event.data ?? {};
}
