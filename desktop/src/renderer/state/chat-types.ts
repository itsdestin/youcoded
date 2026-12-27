import { ChatMessage, ToolCallState, ToolGroupState, type AttentionState, type SpecialistRunView, type ShellRunView, type PageCursor, type TranscriptEvent, type SessionContext, type SessionContextSkill, type SessionContextText, type FloorStop, type InjectedMeta } from '../../shared/types';
import { emptyTotals, type SessionTotals } from './session-totals';
import type { QueuedItem } from '../../shared/session-live-types';
// Re-exported so importers need not reach into shared/types.
export type { ToolCallState, AttentionState };

/** One answer on a parser-detected prompt card; remote clients and Android receive the same shape. */
interface PromptButtonSpec {
  label: string;
  input: string;
  submitInput?: string;
  pick?: { signature: string; index: number };
}

export interface InteractivePrompt {
  promptId: string;
  /** The running device's token for this showing of the card (watching): an answer from another device must carry it. */
  instance?: string;
  title: string;
  description?: string; // Contextual text explaining the prompt (e.g., resume trade-offs)
  // `input` is the keystroke(s) that pick this option. `submitInput` is a rare second
  // write (only older builds' state has it): arrows and `\r` must never share one write.
  // `pick` = a menu with no printed numbers, answered by verified navigation
  // (state/ink-menu-driver.ts), never a fixed keystroke.
  buttons: PromptButtonSpec[];
  /** The button Claude Code highlights (its ❯ cursor): where keyboard focus starts, so
   *  Enter means what it means in the terminal. Absent = recommended, else first. */
  defaultIndex?: number;
  completed?: string; // label of the selected option, if completed
}

// promptId of the "See previous messages" row. It uses the `prompt` timeline kind but
// waits on nothing, so the pty-input send gate must skip it or chat locks on resume.
export const HISTORY_EXPAND_PROMPT_ID = '_history_expand';

// --- Assistant turn types ---

export type AssistantTurnSegment =
  | { type: 'text'; content: string; messageId: string;
      // Native streams per-token deltas merged by partId. Claude Code sends whole blocks
      // with no partId, which append as separate segments.
      partId?: string; sourceUuid?: string; sourceTimestamp?: number; lastSourceUuid?: string; lastSourceTimestamp?: number;
      /** Claude Code's error label when it wrote this text itself. */
      apiError?: string }
  // Reasoning is collapsed above the next text bubble. Its deltas merge into one
  // segment by partId.
  | { type: 'reasoning'; content: string; messageId: string; partId?: string;
      sourceUuid?: string; sourceTimestamp?: number; lastSourceUuid?: string; lastSourceTimestamp?: number }
  | { type: 'tool-group'; groupId: string }
  // A divider can fall inside a running reply: keeping it in the segment stream
  // stops later output overtaking it.
  | { type: 'system-marker'; marker: SystemMarker }
  // ExitPlanMode's `input.plan` as its own bubble. toolUseId dedups re-emits.
  | { type: 'plan'; messageId: string; toolUseId: string; content: string; planFilePath?: string; allowedPrompts?: unknown };

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Native only: output tokens / stream seconds, for the status bar's speed chip. */
  tokensPerSecond?: number;
  /** Native only: the session's real context window. Constant per session. */
  contextLength?: number | null;
  /** Native only: tokens occupying the window after this turn (last step's prompt + output).
   *  inputTokens cannot stand in: it sums across steps and re-counts history. */
  contextUsedTokens?: number;
  /** A live measurement, not a completed transcript: missing context must not fall back
   *  to in+out, which is cumulative here. */
  liveProgress?: true;
  /** Native only: USD for this turn. null = the model has no published price; absent =
   *  no pricing information (a Claude Code turn). */
  costUsd?: number | null;
  /** Native only: the model costs nothing to run. Distinct from an absent costUsd. */
  free?: boolean;
  /** Native only: the turn stopped at the spending pause, having spent about this much. */
  spendPausedUsd?: number;
}

export interface AssistantTurn {
  id: string;
  segments: AssistantTurnSegment[];
  /** Source rows keep in-turn chunks on the correct side of inline cards. */
  presentationReferences?: boolean;
  /** Exact terminal source identity for boundaries discovered in overlapping pages. */
  sourceCompletionUuid?: string;
  /** Epoch ms of the latest event in this reply (`touchTurnTime`): the time shown under it. */
  timestamp?: number;
  /** Only set when stop_reason is non-end_turn (max_tokens, refusal, etc.). Null for normal completions. */
  stopReason: string | null;
  /** Model ID from the transcript (e.g. 'claude-opus-4-7'). Drives per-turn model chip + drift detection. */
  model: string | null;
  /** Token + cache usage from message.usage. Rendered in the opt-in metadata strip. */
  usage: TurnUsage | null;
  /** Anthropic API request ID (req_…). Surfaced in error banners for support correlation. */
  anthropicRequestId: string | null;
}

/** `end_turn` is the normal ending and carries no signal. Shared by the reducer's
 *  turn-creating gate and the render gates so the two cannot diverge. */
/** Endings where the task is not done and the chat offers Keep going: the step limit, the spending pause, a
 *  reply cut off at its length limit, thinking that used the whole allowance, an empty reply. */
export function canKeepGoing(reason: string | null | undefined): boolean {
  return reason === 'max_steps' || reason === 'spend_limit' || reason === 'max_tokens' || reason === 'thinking_exhausted' || reason === 'empty_response' || reason === 'error';
}

export function abnormalStopReason(reason: string | null | undefined): boolean {
  return !!reason && reason !== 'end_turn';
}
/** A segment-less turn renders only with an abnormal stopReason: its footer is all
 *  that keeps an empty reply from ending in silence. */
export function shouldRenderAssistantTurn(turn: AssistantTurn | undefined): turn is AssistantTurn {
  if (!turn) return false;
  return turn.segments.length > 0 || abnormalStopReason(turn.stopReason);
}

// Snapshot of stats and limits taken when /cost or /usage was typed; never updates.
export interface UsageSnapshot {
  entryId: string;              // stable id so re-renders don't duplicate
  timestamp: number;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  contextTokens: number | null;
  contextPercent: number | null;
  duration: number | null;
  apiDuration: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
  /** Edits too large to count, left out of the two numbers above; only when those are the app's own count. Absent = none. */
  largeChangesLeftOut?: number;
  /** Claude subscription use as a PERCENT (0-100), as in ~/.claude/.usage-cache.json. */
  fiveHourUtilization: number | null;
  fiveHourResetsAt: string | null;
  sevenDayUtilization: number | null;
  sevenDayResetsAt: string | null;
  /** Plan windows that are neither 5 hours nor 7 days (a free ChatGPT plan reports only a
   *  30-day one). Absent, not empty, when there are none. */
  otherWindows?: Array<{ utilization: number; resets_at: string; minutes: number }>;
  /** Whose limits the four fields above are; the card names the plan. */
  subscriptionPlan?: 'claude' | 'chatgpt' | 'antigravity';

  // Native sessions run no Claude Code statusline: the figures above come from the
  // app's own totals, and these say how complete they are.

  /** The figures are the app's own count, not Claude Code's statusline. */
  countsFromSessionTotals?: boolean;
  /** Some metered work has no published price, so the cost omits it. Free (local) work
   *  is not a missing price and must never be worded as one. */
  costIsPartial?: boolean;
  /** How many specialist runs are folded into the session figures. */
  specialistRuns?: number;
}

// What the session started with (system prompt, instructions, skills, tools), drawn
// by the session-start panel. All-null truncation fields = nothing was cut.
export type { SessionContext, SessionContextSkill, SessionContextText };

// Thin divider recording a command's side effect (/clear, /compact). Permanent.
export interface SystemMarker {
  id: string;
  timestamp: number;
  label: string;                                // e.g. "Conversation cleared"
  variant?: 'clear' | 'compact' | 'info' | 'model'; // For styling hooks
  // Text the marker reveals on click; set only on compact markers.
  summary?: string;
  // Native compaction only: the user message that opens the kept recent tail
  // (null = unknown). Present → archive-boundary.ts dims only entries above it.
  retainedFromUuid?: string | null;
}

// /copy [N] picker for a turn with several copyable pieces. Removed on click or cancel.
export interface CopyPickerOption {
  id: string;
  label: string;       // e.g. "Full response", "Code block 1 (python)"
  preview: string;     // First ~80 chars for button subtitle
  content: string;     // The actual text to copy
}

export type TimelineEntry =
  // `pending`: added by USER_PROMPT, confirmed by the oldest matching transcript user
  // message (not by content-matching recent entries, which drops repeated sends).
  // A queued send writes no timeline entry: it joins at the end when the host drains it.
  // `injected`: the host wrote this user-role turn (e.g. 'specialist-report'); it draws as
  // a collapsed report card, never as the user's words. `injectedMeta` is its header.
  // `uuid`: the transcript line that confirmed or created the entry; a hydrate uses it to
  // tell an unapplied echo from older history.
  // `sendId`/`sendNote`: this screen's id for the send, and whether the computer got it
  // (`unsure` | `not-sent`). Both drop when the transcript confirms.
  // `sendTransport: 'queue'`: handed to the host queue (never gets the retry Enter);
  // `boundUuid`: the transcript line it became, so it confirms by identity.
  // `sendStale`: the screen stopped waiting for the echo; still pending, but no longer held
  // at the bottom. `sentAfterTurn`: the reply it was drawn after ('' = none).
  | { kind: 'user'; message: ChatMessage; pending?: boolean; injected?: string; injectedMeta?: InjectedMeta; uuid?: string; sendId?: string; /** Drawn after a line with these words had already arrived, which may or may not be this message. */ echoed?: true; sendTransport?: 'direct' | 'pty' | 'queue'; boundUuid?: string; sendNote?: 'unsure' | 'not-sent'; sendNoteDismissed?: boolean; sendRefused?: true; sendStale?: true; sendAccepted?: true; sentAfterTurn?: string; neverTyped?: true }
  | { kind: 'assistant-turn'; turnId: string; afterMarkerId?: string }
  | { kind: 'prompt'; prompt: InteractivePrompt }
  // /cost and /usage render a snapshot card inline. Permanent (not dismissible).
  | { kind: 'usage-card'; snapshot: UsageSnapshot }
  // Thin "Conversation cleared" / "Compacted" dividers
  | { kind: 'system-marker'; marker: SystemMarker }
  // A /skill-name invocation: a compact card, not a user bubble, since the instructions
  // can be huge. `skillPath` opens the real SKILL.md.
  | { kind: 'skill-invocation'; id: string; skillId: string; displayName: string; args?: string; skillPath?: string; timestamp: number }
  // Spinner card while /compact (or resume-from-summary) is running
  | { kind: 'compacting'; id: string; startedAt: number }
  // /copy picker when the target turn has multiple copyable blocks
  | { kind: 'copy-picker'; id: string; options: CopyPickerOption[] }
  // "Couldn't compact / clear" card. Data only (serializable): words and buttons come from
  // `op`. On screen only: never recorded or copied between screens.
  | { kind: 'control-failure'; id: string; op: ControlFailureOp; why?: ControlFailureWhy; detail?: string; clearsBefore?: string[] };

export type ControlFailureOp = 'compact' | 'clear';
/** `unanswered`: a clear whose answer never came. Anything else gets the plain "Couldn't …" line. */
export type ControlFailureWhy = 'summary-failed' | 'interrupted' | 'unanswered';
/** The "Conversation cleared" lines a screen holds. */
export const clearMarkerIds = (timeline: readonly TimelineEntry[]): string[] =>
  timeline.flatMap((e) => (e.kind === 'system-marker' && e.marker.variant === 'clear' ? [e.marker.id] : []));

export interface SessionChatState {
  timeline: TimelineEntry[];
  toolCalls: Map<string, ToolCallState>;
  toolGroups: Map<string, ToolGroupState>;
  assistantTurns: Map<string, AssistantTurn>;
  isThinking: boolean;
  /** Live native request accounting only; never serialized or added to totals. */
  inProgressUsage: TurnUsage | null;
  /** Host event time watermark for ordering progress/terminal/heartbeat. Infinity closes an unstamped terminal lane until a recorded new user turn. */
  usageProgressAt: number;
  /** Progress heartbeat identity is separate from durable transcript seenUuids. */
  usageProgressUuid: string | null;
  /** ID of the current tool group (tools are appended here until next message) */
  currentGroupId: string | null;
  /** ID of the current assistant turn (text + tool groups accumulate here) */
  currentTurnId: string | null;
  /** Recorded user identity for scoped direct Stop completion (not an assistant bubble id). */
  transcriptTurnUuid?: string;
  /** Timestamp of last activity from Claude — used to reset the thinking timeout */
  lastActivityAt: number;
  /** Tool IDs belonging to the current active turn — cleared on turn end */
  activeTurnToolIds: Set<string>;
  /**
   * Drives the "is something wrong?" banner; 'ok' shows the normal ThinkingIndicator.
   * Reset to 'ok' on any transcript activity or endTurn().
   */
  attentionState: AttentionState;
  /** Provider error text for the 'error' banner (native only). Cleared by endTurn() and the next USER_PROMPT. */
  errorMessage: string | null;
  /** Which known failure errorMessage is (e.g. 'openrouter-key-rejected'), so the banner picks
   *  its button without matching the sentence. Set and cleared with errorMessage. */
  errorCode: string | null;
  /** Kind of failure (temporary | account | too-long | blocked | unknown). Native only; null from an older host. */
  errorKind: string | null;
  /** The model and provider type errorMessage came from. Read only while the error card shows. */
  errorFrom?: { model: string; providerType?: string };
  /** Native only: the provider has gone silent. Drives the retry countdown; `willRetry` is true
   *  when the harness will retry the step itself. Cleared by any later activity and endTurn(). */
  stallWarning: { retryInMs: number; willRetry: boolean; reason?: string } | null;
  /** When the parked step last said anything, on this client's clock. Later heartbeats leave it alone. */
  stalledSince: number | null;
  /** A saved reply that never finished (state/unfinished-reply.ts); `after` = the key of the entry it followed. */
  unfinishedReply?: { kind: import('./unfinished-reply').UnfinishedKind; after: string | null };
  /** Helper run records that arrived before their card, by childId (latest only). Never serialized. */
  parkedSpecialistRuns?: Map<string, SpecialistRunView>;
  /** Background-shell records that arrived before their Bash card, by toolUseId (latest only):
   *  an older history page may hold the card. Never serialized. */
  parkedShellRuns?: Map<string, import('../../shared/types').ShellRunView>;
  /**
   * Native: the model is reading the prompt (prefill), which can take minutes locally. Cleared by
   * the first text or reasoning, a new user turn and endTurn(). It survives a stall-warning
   * heartbeat, which is about this same prefill.
   */
  promptProcessing: { promptTokens: number; budgetMs: number; source?: 'prompt' | 'tool-output'; processed?: number; cached?: number; etaMs?: number | null; timeMs?: number } | null;
  /** When visible output last arrived (any event bumps lastActivityAt). The thinking indicator
   *  hides while this is fresh. null until the first output. */
  lastOutputAt: number | null;
  /** Last non-spinner buffer change: tells a ticking spinner from real output. */
  lastBufferActivityAt: number;
  /** Compaction in flight; cleared by the compact summary or the first turn-complete after it
   *  (resume-from-summary writes a new file). Holds the pre-compaction token count. */
  compactionPending: { id?: string; startedAt: number; beforeContextTokens: number | null; awaitsResult?: boolean; hostOwned?: boolean } | null;
  /**
   * Native only: window occupancy after a /compact or /clear. Neither runs a turn, so the gauge
   * (read from the last turn's usage) would stay stale. Cleared by the next turn-complete, whose
   * measured count wins.
   */
  contextUsedOverride: number | null;
  /** Native only: the bound model's memory residency, for ChatView's loading bar. null = unknown
   *  or not native. Separate from attentionState: it is engine state, not turn state. */
  modelState: import('../../shared/engine-types').EngineModelState | null;
  /** Bound model id + size for the banner copy (from native:model-state). */
  modelInfo: { modelId: string; sizeBytes: number | null } | null;
  /** While loading: bytes resident so far; null when unavailable. */
  modelLoadedBytes: number | null;
  /** While loading with no byte measurement: past loads' duration here (ms). */
  modelLoadExpectedMs: number | null;
  /** Why an unloaded model is not in memory when it was not to save memory. */
  modelUnloadReason?: string | null;
  /** The model has been fully loaded once. Separates "slept after use" (offer Reload) from
   *  "first load not finished" (show loading, never a reload prompt). */
  modelEverResident: boolean;
  /** Paged history: `cursor` fetches the next older page; `loading` allows one request at a time. */
  history: { cursor: PageCursor | null; hasMore: boolean; loading: boolean; hydrated?: boolean; failed?: boolean;
    /** A reopened chat's history failed to load and is being asked for again by itself. */
    retrying?: boolean };
  /** Transcript line uuids already applied: the dedup key for user and assistant text, which a
   *  crash reload delivers twice (replay and live). Native deltas each get a fresh uuid. */
  seenUuids: Set<string>;
  /** Set by a fill's reset while a sent bubble waits: the lines this screen had already shown, so the fill's page can tell which of its lines is that message arriving. */
  shownBeforeReset?: Set<string>;
  /** Sends whose answer is awaited before their bubble is drawn, with the user lines that arrived meanwhile and confirmed nothing: one of them may be the message itself. */
  sendsInFlight?: Array<{ sendId: string; landed: string[] }>;
  /**
   * Messages the native host queued behind a running turn, shown in the strip, not the timeline.
   * One leaves when its transcript user message arrives (oldest content match) or the strip's
   * Cancel/Edit removes it. `content` is the display string, for that match.
   */
  queuedMessages: QueuedItem[];
  /** The model the computer last announced, until a reply proves it: without it every screen but
   *  the picking one shows the old model. `turnId` is the turn then in flight, whose remaining
   *  text still carries the old model. Not serialized. */
  modelAnnounced: { model: string; turnId: string | null } | null;

  /** Session-so-far totals for the status bar and /usage; see session-totals.ts. */
  totals: SessionTotals;
  /** The session's starting context, for the panel and the "Context was trimmed" banner.
   *  Not a timeline entry, so it survives resume. */
  sessionContext: SessionContext | null;
  /** Claude Code background-task end states, by launching toolUseId and by task id. Kept apart
   *  from cards: history loads newest first, so "finished" is often read before its card. */
  ccBackgroundOutcomes: Record<string, import('../../shared/types').CcBackgroundRun>;
  /** The "Background" chip's list, independent of which cards are loaded. */
  backgroundCommands: import('./background-commands').BackgroundCommands;
  /** The Browser's open approval card for this conversation (host's `session:live browser-ask`); a phone draws its card from this. Absent = none. */
  browserAsk?: import('../../shared/browser-types').BrowserPrompt | null;
  /** The media cost card this conversation is waiting on; null/absent = none. */
  mediaAsk?: import('../../shared/media-types').MediaAskFact | null;
  /** What became of each message Claude sent another session, by `msg_id`. A map, not a card
   *  field: the notice can load before the card. */
  peerDeliveries?: Record<string, import('../../shared/peer-delivery').PeerDeliveryState>;
  /** Each workflow's latest progress, by its Workflow call's id (host's `session:live workflow`). Live only: a finished
   *  workflow's card reads its result from ccBackground. Absent = none seen. */
  workflowRuns?: Record<string, import('../../shared/workflow-plan').WorkflowProgress>;
  /** What Claude Code has running in the background now (host's `session:live running-work`, state/running-work-fact.ts),
   *  whether or not its card is loaded. Absent = the computer has not said (a native chat, or an older Claude Code). */
  runningWork?: import('../../shared/running-work').RunningWork;
}

export function createSessionChatState(): SessionChatState {
  return {
    timeline: [],
    toolCalls: new Map(),
    toolGroups: new Map(),
    assistantTurns: new Map(),
    isThinking: false,
    inProgressUsage: null,
    usageProgressAt: 0,
    usageProgressUuid: null,
    currentGroupId: null,
    currentTurnId: null,
    lastActivityAt: 0,
    activeTurnToolIds: new Set(),
    attentionState: 'ok',
    errorMessage: null,
    errorCode: null,
    errorKind: null,
    stallWarning: null,
    stalledSince: null,
    promptProcessing: null, // deliberately not saved: progress of a request in flight
    lastOutputAt: null,
    lastBufferActivityAt: 0,
    compactionPending: null,
    contextUsedOverride: null,
    modelState: null,
    modelInfo: null,
    modelLoadedBytes: null,
    modelLoadExpectedMs: null,
    modelEverResident: false,
    seenUuids: new Set(),
    queuedMessages: [],
    modelAnnounced: null,
    history: { cursor: null, hasMore: false, loading: false },
    totals: emptyTotals(),
    sessionContext: null,
    ccBackgroundOutcomes: {},
    backgroundCommands: {},
  };
}

export type ChatAction =
  | { type: 'RESET' }
  /** Dev workbench only (workbench/seed-chat.ts): timelines built by replaying fixtures, handed in whole. */
  | { type: 'CHAT_STATE_SEEDED'; sessions: SerializedChatState }
  /** A session is about to be filled from a fresh page: start it over, keeping rows this screen queued. */
  | { type: 'SESSION_FILL_RESET'; sessionId: string }
  /** /compact or /clear failed after it ran: draw the failure card in this chat (replaces an earlier card for the same op). */
  /** `clearsBefore` (with `unanswered`): the clear lines already there when it was asked for; any other one that arrives is its answer. */
  | { type: 'CONTROL_FAILURE_CARD'; sessionId: string; op: ControlFailureOp; why?: ControlFailureWhy; detail?: string; clearsBefore?: string[] }
  /** The card's job is over (Try again worked): take it out. */
  | { type: 'CONTROL_FAILURE_CLEARED'; sessionId: string; op: ControlFailureOp }
  /** The computer's record says a turn is in flight and the page-filled copy does not show it. Only turns the indicator on. */
  | { type: 'SESSION_WORKING_SYNCED'; sessionId: string; working: boolean }
  | { type: 'SESSION_INIT'; sessionId: string }
  | { type: 'SESSION_REMOVE'; sessionId: string }
  /** A past chat on the phone became a running chat: its timeline moves to the new id, so the
   *  screen does not empty and refill. */
  | { type: 'SESSION_STATE_MOVE'; from: string; to: string; /** the old tab keeps what it shows */ keep?: boolean }
  | {
      type: 'USER_PROMPT';
      sessionId: string;
      content: string;
      timestamp: number;
      // Attached-file paths, so paths with spaces still render as pills.
      attachments?: string[];
      /** This screen's id for the send, so the bubble can say whether the computer got it. */
      sendId?: string;
      /** The runner already answered that it took it. */
      accepted?: true;
      /** Direct/uncertain sends must never receive the terminal's automatic Enter retry. */
      sendTransport?: 'direct' | 'pty' | 'queue';
      /** Draw the bubble without starting a turn: a past chat's first message, before the chat runs.
       *  The later real send of the same sendId starts the turn. */
      noTurn?: boolean;
    }
  | { type: 'SEND_TRANSPORT'; sessionId: string; sendId: string; transport: 'direct' | 'pty' }
  | {
      /** Preserve refused/uncertain text without accepting a turn or changing runtime status. */
      type: 'UNSENT_RETAINED';
      sessionId: string;
      content: string;
      timestamp: number;
      attachments?: string[];
      sendId: string;
      note: 'unsure' | 'not-sent';
      /** 'queue': the host's queue may hold it, and claims the bubble by id. */
      sendTransport?: 'queue';
    }
  | {
      // `unsure`, `not-sent`, or null (received: no note).
      type: 'SEND_NOTE';
      sessionId: string;
      sendId: string;
      note: 'unsure' | 'not-sent' | null;
      /** With note null: Dismiss. Hide the note, keep the bubble, never re-add an "unsure" one. */
      dismissed?: true;
      /** With note null: the runner took it, so it is never called "Not sure" again. */
      accepted?: true;
    }
  /** A send left whose bubble is drawn only after the answer (the recorded line can arrive first). */
  | { type: 'SEND_STARTED'; sessionId: string; sendId: string }
  | {
      // The screen stopped waiting for these bubbles' echo.
      type: 'SENDS_STALE';
      sessionId: string;
      /** `message.id` of each stale bubble (not every bubble has a sendId). */
      messageIds: string[];
      /** The clock the hook judged ages by, so the reducer stays pure. */
      now: number;
    }
  | {
      // "Send again": the unconfirmed bubble goes and the same words go out as a new send.
      type: 'SEND_DISCARD';
      sessionId: string;
      sendId: string;
    }
  | {
      // The host's whole queue as it is now; replaces the list, so every screen converges.
      type: 'QUEUE_SYNCED';
      sessionId: string;
      queue: QueuedItem[];
      /** Recent Claude Code queue sends and the transcript line each became. */
      bound?: { sendId: string; uuid: string }[];
      /** Sends being delivered that the strip does not list: a strip row that leaves into this list becomes a chat bubble at once. */
      sending?: string[];
      /** When this screen received the snapshot (the reducer stays pure); the time a strip row's new bubble is stamped with. */
      at?: number;
    }
  | {
      // Claude Code refused a model switch: take back the "Model switched to X" divider.
      type: 'MODEL_SWITCH_RETRACT';
      sessionId: string;
      markerId: string;
    }
  | {
      // The host announced a model change; see SessionChatState.modelAnnounced.
      type: 'MODEL_ANNOUNCED';
      sessionId: string;
      model: string;
    }
  | {
      // Antigravity system note (plan, "context restored"). Same markerId replaces in place.
      type: 'AGY_NOTE';
      sessionId: string;
      markerId: string;
      timestamp: number;
      label: string;
    }
  | {
      // Antigravity: a message sent mid-turn waits in the queue strip, drawn from this screen only.
      // The recorded user line removes it by content; a refused send uses QUEUED_MESSAGE_REMOVED.
      type: 'QUEUED_MESSAGE_ADDED';
      sessionId: string;
      queueId: string;
      content: string;
      timestamp: number;
      attachments?: string[];
    }
  | {
      // Sent for both outcomes of native:queue-remove (removed, or already drained) so the strip
      // row never lingers. No-op for an unknown id.
      type: 'QUEUED_MESSAGE_REMOVED';
      sessionId: string;
      queueId: string;
    }
  | {
      // Antigravity: a waiting message was delivered. If its recorded line has not drawn the bubble
      // yet, the row becomes the pending bubble now, so it is never without one.
      type: 'QUEUED_MESSAGE_SETTLED';
      sessionId: string;
      queueId: string;
      sendId: string;
      content: string;
      timestamp: number;
      attachments?: string[];
    }
  | {
      // Antigravity refused a message already stamped as a user line: take the bubble back.
      type: 'USER_LINE_RETRACTED';
      sessionId: string;
      uuid: string;
    }
  /** A running workflow's progress. */
  | { type: 'WORKFLOW_PROGRESS'; sessionId: string; toolUseId: string; progress: import('../../shared/workflow-plan').WorkflowProgress }
  /** What runs in the background now. */
  | { type: 'RUNNING_WORK_CHANGED'; sessionId: string; work: import('../../shared/running-work').RunningWork }
  /** What became of a message Claude sent to another session. */
  | { type: 'PEER_DELIVERY'; sessionId: string; msgId: string; state: import('../../shared/peer-delivery').PeerDeliveryState }
  /** The Browser's approval card, or null once it closes. */
  | { type: 'BROWSER_ASK_CHANGED'; sessionId: string; prompt: import('../../shared/browser-types').BrowserPrompt | null }
  /** The media cost card, or null once it is answered, stopped or withdrawn. */
  | { type: 'MEDIA_ASK_CHANGED'; sessionId: string; ask: import('../../shared/media-types').MediaAskFact | null }
  | {
      type: 'SHOW_PROMPT';
      sessionId: string;
      promptId: string;
      instance?: string;
      title: string;
      description?: string;
      buttons: PromptButtonSpec[];
      defaultIndex?: number;
    }
  | {
      type: 'COMPLETE_PROMPT';
      sessionId: string;
      promptId: string;
      selection: string;
    }
  | {
      type: 'DISMISS_PROMPT';
      sessionId: string;
      promptId: string;
    }
  | {
      // The reducer decides from exitCode and turn-in-flight whether to show 'session-died'.
      type: 'SESSION_PROCESS_EXITED';
      sessionId: string;
      exitCode: number;
      /** The app ended it and keeps the tab (a chat that needs an update): never read as a crash. */
      onPurpose?: boolean;
    }
  | {
      // Native only: model residency changed.
      type: 'NATIVE_MODEL_STATE_CHANGED';
      sessionId: string;
      state: import('../../shared/engine-types').EngineModelState;
      modelId: string;
      sizeBytes: number | null;
      loadedBytes?: number | null;
      loadExpectedMs?: number | null;
      unloadReason?: string | null;
    }
  | {
      // Native only: a provider or stream failure ended the turn ('session-error' transcript event).
      type: 'NATIVE_REPLY_UNFINISHED';
      sessionId: string;
      kind: import('./unfinished-reply').UnfinishedKind;
    }
  | {
      type: 'NATIVE_SESSION_ERROR';
      sessionId: string;
      message: string;
      /** Host event clock, when dispatched from a transcript event. */
      timestamp?: number;
      /** The session-error event's optional `errorCode` (see SessionChatState). */
      errorCode?: string;
      /** The session-error event's optional `errorKind` (see SessionChatState). */
      errorKind?: string;
      errorFrom?: SessionChatState['errorFrom'];
      /** The failing event's uuid, for totals dedup; some dispatchers have no event. */
      uuid?: string;
      /** What the failed turn had already spent — same contract as
       *  TRANSCRIPT_INTERRUPT's. */
      usage?: TurnUsage;
    }
  | {
      // The session's starting context, sent on start/resume. null = not reported.
      type: 'SESSION_CONTEXT';
      sessionId: string;
      context: SessionContext | null;
    }
  | {
      // Another device took over this session: end the local turn (not an error). App's MovedGate
      // is the visible surface; `device` may be absent.
      type: 'SESSION_MOVED';
      sessionId: string;
      device?: string;
    }
  | {
      // Pure state write from the computer's screen reading.
      type: 'ATTENTION_STATE_CHANGED';
      sessionId: string;
      state: AttentionState;
      /** Apply only while attention is this, so clearing "stuck" cannot wipe a different state. */
      onlyFrom?: AttentionState;
    }
  | {
      // A thinking block without text: bumps lastActivityAt and clears attentionState.
      type: 'TRANSCRIPT_THINKING_HEARTBEAT';
      sessionId: string;
      /** A turn began with no new message: show it running and drop the last failure. */
      turnStarted?: boolean;
      usageProgress?: TurnUsage;
      uuid?: string;
      timestamp?: number;
      // Present = the stream stalled (countdown); absent clears any stall warning.
      stallWarning?: { retryInMs: number; willRetry: boolean; reason?: string };
      // Present = the turn is parked; absent clears it.
      stalled?: true;
      silentMs?: number;
      promptProcessing?: { promptTokens: number; budgetMs: number; source?: 'prompt' | 'tool-output'; processed?: number; cached?: number; etaMs?: number | null; timeMs?: number };
    }
  | {
      // Native only: a manual stall Retry abandoned an attempt. Remove its segments, or the re-run
      // merges into them and the sentence shows twice.
      type: 'NATIVE_PARTS_DROPPED';
      sessionId: string;
      partIds: string[];
    }
  | {
      // Native only: tool arguments are streaming. A display-only "preparing" card keyed by the real
      // tool call id, which TRANSCRIPT_TOOL_USE replaces in place.
      type: 'NATIVE_TOOL_PREPARING';
      sessionId: string;
      toolCallId: string;
      toolName: string;
      chars: number;
      // The step is being retried; withdraw this card. No-op if the id already
      // became a real tool.
      cleared?: boolean;
      /** This card can be a reply's first content, so the reply is timed from it. */
      timestamp?: number;
    }
  | {
      // Reasoning delta, merged by partId.
      type: 'TRANSCRIPT_ASSISTANT_REASONING';
      sessionId: string;
      uuid: string;
      text: string;
      timestamp: number;
      partId?: string;
      // Set for a specialist child's reasoning: it goes into the launching Task card.
      parentAgentToolUseId?: string;
    }
  | {
      type: 'PERMISSION_REQUEST';
      sessionId: string;
      toolName: string;
      input: Record<string, unknown>;
      requestId: string;
      permissionSuggestions?: string[];
      // The ask came from a specialist child: nest it under the launching Task card (by
      // parentToolCallId, else childId). Absent on the parent's own asks.
      specialist?: { childId: string; agentType: string; title: string; parentToolCallId?: string };
      // Native only: the deny-list rule won; "Always allow" gets a warning.
      denyListed?: boolean;
      // Native only: a path outside the session folder. "Always allow" is hidden, since the engine
      // re-asks for external calls and could not honour the grant.
      external?: boolean;
      // Native only: the removal-target floor, which no rule skips: hide "Always allow".
      floorStop?: FloorStop;
      risk?: FloorStop;
      /** See ToolCallState.checkNote. */
      checkNote?: string;
      // Native only: mode at ask time. 'full-auto' + denyListed shows the safety-stop footer.
      permissionMode?: 'ask' | 'auto-edit' | 'plan' | 'full-auto';
      /** See ToolCallState.chainsHonoured. */
      chainsHonoured?: boolean;
      /** See ToolCallState.automaticModels. */
      automaticModels?: { budget?: string; frontier?: string };
      /** See ToolCallState.blockedTools. */
      blockedTools?: string[];
    }
  | {
      type: 'PERMISSION_EXPIRED';
      sessionId: string;
      requestId: string;
      /** Only 'hook-closed' (Claude Code's own menu may still be live) keeps the card. Absent =
       *  resolve: older clients and the native broker send no reason. */
      reason?: 'app-timeout' | 'delivery-failed' | 'hook-closed';
    }
  | {
      /** Quietly settle a kept (expired) card: its menu left the terminal or the user dismissed it. */
      type: 'PERMISSION_CARD_RESOLVED';
      sessionId: string;
      toolUseId: string;
    }
  | {
      // A specialist's ledger record changed (also replayed on attach); lands on the Task card by
      // run.parentToolCallId. Steering notes arrive inside run.notes.
      type: 'SPECIALIST_RUN_CHANGED';
      sessionId: string;
      run: SpecialistRunView;
    }
  | {
      // A background shell's record lands on its Bash card; an unknown card drops it.
      type: 'SHELL_RUN_CHANGED';
      sessionId: string;
      run: ShellRunView;
    }
  | {
      type: 'PERMISSION_RESPONDED';
      sessionId: string;
      requestId: string;
    }
  | {
      // An answer drawn before the computer confirms (permission-answer.ts). `pending`; `waiting`:
      // reply lost; `settled`: confirmed; `undone`: restore the card (`unconfirmed` says why).
      type: 'PERMISSION_ANSWER';
      sessionId: string;
      requestId: string;
      step: 'pending' | 'waiting' | 'settled' | 'undone';
      unconfirmed?: boolean;
    }
  | {
      // Sets passwordAsk on the Bash card (or a specialist's nested segment) named by toolUseId.
      type: 'PASSWORD_REQUEST';
      sessionId: string;
      requestId: string;
      toolUseId: string;
      command: string;
      via?: string;
      triesLeft?: number;
      specialist?: { childId: string; agentType: string; title: string; parentToolCallId?: string };
    }
  | {
      // Clears passwordAsk wherever this requestId set it (delivered, refused, closed, torn down).
      type: 'PASSWORD_RESOLVED';
      sessionId: string;
      requestId: string;
    }
  | {
      // This ask was answered on another device; no-op unless the card is still awaiting.
      type: 'PERMISSION_RESOLVED_ELSEWHERE';
      sessionId: string;
      requestId: string;
      // Clear without the "answered elsewhere" note, which would name the wrong device.
      silent?: boolean;
      // Destin, watching deck W-12: the host names the paired device that answered (hook event payload `answeredFrom`).
      answeredFrom?: { device: string; allowed: boolean };
    }
  | {
      // After a reconnect's replay: awaiting cards not listed were answered while away.
      type: 'PERMISSION_REPLAY_COMPLETE';
      sessionId: string;
      pendingRequestIds: string[];
    }
  | {
      type: 'TRANSCRIPT_USER_MESSAGE';
      sessionId: string;
      uuid: string;
      text: string;
      timestamp: number;
      // A slash command read from its tags. Starts no turn: many get no reply.
      slashCommand?: boolean;
      /** Files attached to a Claude Code queue send (TranscriptEvent.data.attachedFiles), drawn as chips. */
      attachedFiles?: string[];
      /** The id of the send that typed this line, where the computer running the chat names it (built-in and Antigravity chats). */
      sendId?: string;
      // Host-injected user turn: drawn as a report card, not a bubble.
      injected?: string;
      injectedMeta?: InjectedMeta;
      // Set for subagent events: the briefing is dropped from the main timeline (the Agent card
      // already shows it).
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  | {
      type: 'TRANSCRIPT_ASSISTANT_TEXT';
      sessionId: string;
      uuid: string;
      text: string;
      timestamp: number;
      // message.model, so the model label shows on in-flight turns.
      model?: string;
      // Native delta id: same partId merges into the last text segment.
      partId?: string;
      /** Claude Code's error label on a reply it wrote itself. */
      apiError?: string;
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  | {
      type: 'TRANSCRIPT_TOOL_USE';
      sessionId: string;
      uuid: string;
      toolUseId: string;
      toolName: string;
      toolInput: Record<string, unknown>;
      // Event time (epoch ms). Required so a producer that drops it fails the build: child tool
      // rows use it to place a specialist's mid-run notes between tool calls.
      timestamp: number;
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  | {
      type: 'TRANSCRIPT_TOOL_RESULT';
      sessionId: string;
      uuid: string;
      /** When the result happened; moves the reply's shown time forward (touchTurnTime). */
      timestamp?: number;
      toolUseId: string;
      result: string;
      isError: boolean;
      structuredPatch?: import('../../shared/types').StructuredPatchHunk[];
      /** Claude Code: the result is only a launch receipt — see ToolCallState.ccBackground. */
      backgroundTaskId?: string;
      /** Claude Code Monitor: started `persistent` (runs until stopped or the session exits). */
      backgroundPersistent?: boolean;
      /** Claude Code TaskStop: the task a successful stop ended. */
      stoppedTaskId?: string;
      /** Claude Code SendMessage: the finished helper this call resumed. */
      resumedTaskId?: string;
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  | {
      // Claude Code background work ended. Matched to its card by toolUseId, else task id.
      type: 'TRANSCRIPT_BACKGROUND_TASK';
      sessionId: string;
      uuid: string;
      /** When the notice was read — the command list's "ended" time. */
      timestamp?: number;
      toolUseId?: string;
      exitCode?: number;
      taskIds: string[];
      status: Exclude<import('../../shared/types').CcBackgroundRun['status'], 'running'>;
      summary?: string;
      result?: string;
      ending?: import('../../shared/types').CcBackgroundRun['ending'];
      parentAgentToolUseId?: string;
    }
  | {
      // Native /skill-name: a compact card; the instructions never reach the timeline.
      type: 'TRANSCRIPT_SKILL_INVOKED';
      sessionId: string;
      uuid: string;
      timestamp: number;
      skillId: string;
      displayName: string;
      args?: string;
      skillPath?: string;
    }
  | {
      // End of replay: fail tool cards left 'running' where the transcript stopped. Only when
      // `sessionIdle`, since the same replay fires on a live re-dock.
      type: 'TRANSCRIPT_REPLAY_COMPLETE';
      sessionId: string;
      sessionIdle: boolean;
    }
  | {
      type: 'TRANSCRIPT_TURN_COMPLETE';
      sessionId: string;
      uuid: string;
      timestamp: number;
      stopReason: string | null;
      model: string | null;
      anthropicRequestId: string | null;
      usage: TurnUsage | null;
      // Set on sub-agent turn-completes, which the reducer drops.
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  | {
      // A finished specialist's total spend for the parent's totals. Not a turn event: ends no turn
      // and draws nothing.
      type: 'TRANSCRIPT_SUBAGENT_USAGE';
      sessionId: string;
      uuid: string;
      timestamp: number;
      usage: TurnUsage | null;
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  // Claude Code's "[Request interrupted by user]" markers: ends the turn, draws no bubble.
  | {
      type: 'DIRECT_STOP_CONFIRMED';
      sessionId: string;
      uuid: string;
      userUuid: string;
      timestamp: number;
      usage?: never;
    }
  | {
      type: 'TRANSCRIPT_INTERRUPT';
      sessionId: string;
      uuid: string;
      timestamp: number;
      kind: 'plain' | 'tool-use';
      /** Native only: the abandoned turn's spend, added to totals, not to the turn. */
      usage?: TurnUsage;
    }
  // Paged history: a page is fetched when the top of the list scrolls into view.
  | { type: 'HISTORY_PAGE_REQUESTED'; sessionId: string }
  | { type: 'HISTORY_PAGE_FAILED'; sessionId: string; /** A reopened chat's history could not be read. */ lost?: boolean; /** ...and is about to be asked for again. */ retrying?: boolean }
  | {
      type: 'HISTORY_PAGE_LOADED';
      sessionId: string;
      /** Parsed events for this page, oldest -> newest. */
      events: TranscriptEvent[];
      /** Main confirmed that unfinished work on this history page is no longer live. */
      reconcileInterrupted?: boolean;
      /** Tool ids known to predate a resumed CC process (page may also have new work). */
      reconcileInterruptedToolIds?: string[];
      /** CC: no process of this app is attached to this transcript — see TranscriptPageResult.reconcileBackground. */
      reconcileBackground?: boolean;
      /** Handle for the page OLDER than this one; null when hasMore is false. */
      cursor: PageCursor | null;
      hasMore: boolean;
    }
  // The /cost or /usage card; a snapshot.
  | {
      type: 'SHOW_USAGE_CARD';
      sessionId: string;
      snapshot: UsageSnapshot;
    }
  // Fresh Antigravity limits for that one usage card.
  | {
      type: 'USAGE_CARD_LIMITS';
      sessionId: string;
      entryId: string;
      limits: Pick<UsageSnapshot, 'fiveHourUtilization' | 'fiveHourResetsAt' | 'sevenDayUtilization' | 'sevenDayResetsAt'>;
    }
  // /clear wipes the timeline and adds a divider (Claude Code's own reset goes via the PTY).
  // endTurn() fails orphaned tools.
  | {
      type: 'CLEAR_TIMELINE';
      sessionId: string;
      /** ABSENT = reset the turn and draw no divider: a live native `context-clear` event, whose
       *  line the `session:live` clear draws. */
      markerId?: string;
      timestamp: number;
    }
  // Typed `/model <alias>`: a divider instead of the raw bubble, dispatched only after the PTY
  // send went through.
  | {
      type: 'MODEL_SWITCH_MARKER';
      sessionId: string;
      markerId: string;
      timestamp: number;
      label: string;           // e.g. "Model switched to Opus"
    }
  // Sets compactionPending and draws the spinner card.
  | {
      type: 'COMPACTION_PENDING';
      sessionId: string;
      cardId: string;
      timestamp?: number;
      beforeContextTokens: number | null;
      // Native: the IPC answer ends this spinner, so the 3-minute watchdog must not guess: a slow
      // local summary can run longer.
      awaitsResult?: boolean;
      // The computer ends this spinner itself: no screen watchdog.
      hostOwned?: boolean;
    }
  // A stopped summary: drop the spinner with no marker.
  | { type: 'COMPACTION_CANCELLED'; sessionId: string; operationId?: string }
  // Remove the spinner, clear the timeline, add the marker.
  | {
      type: 'COMPACTION_COMPLETE';
      sessionId: string;
      markerId: string;
      // A durable summary needs no spinner and must not end a newer live turn.
      recorded?: boolean;
      /** Exact predecessor from ordered page replay; not persisted or inferred from clocks. */
      predecessorUuid?: string;
      predecessorToolUseId?: string;
      operationId?: string;
      timestamp?: number;
      afterContextTokens: number | null;
      // Native only: Claude Code reads this from its statusline, which native never writes.
      beforeContextTokens?: number | null;
      aborted?: boolean;       // true when watchdog fires — marker text differs
      summary?: string;        // Full compaction summary, surfaced as expandable section under the marker
      // Native spontaneous compaction sets no compactionPending, so bypass the stale-event guard.
      auto?: boolean;
      /** Who started it, per Claude Code; 'auto' is named in the divider. */
      ccTrigger?: 'auto' | 'manual';
      // Native: the kept tail's first user message (see SystemMarker).
      retainedFromUuid?: string | null;
    }
  // A history rewrite outside a turn (/compact, /clear). Separate from COMPACTION_COMPLETE so
  // the new occupancy and the summary's bill land even when no marker is drawn.
  | {
      type: 'NATIVE_HISTORY_REWRITTEN';
      sessionId: string;
      /** The totals add is not idempotent and re-dock replay re-delivers the event. */
      uuid: string;
      /** Occupancy after the rewrite; null when unknown. */
      contextUsedTokens: number | null;
      /** The summary call's own usage; absent on /clear. */
      usage?: TurnUsage;
    }
  // /copy picker for multi-block turns
  | {
      type: 'SHOW_COPY_PICKER';
      sessionId: string;
      id: string;
      options: CopyPickerOption[];
    }
  // Clicked an option or dismissed the picker
  | {
      type: 'DISMISS_COPY_PICKER';
      sessionId: string;
      id: string;
    };

export type ChatState = Map<string, SessionChatState>;

// ───────────────────────── Serialization ─────────────────────────
// Maps and Sets are not JSON-safe: flatten ChatState for remote hydration.

interface SerializedSessionChatState {
  timeline: TimelineEntry[];
  toolCalls: Array<[string, ToolCallState]>;
  toolGroups: Array<[string, ToolGroupState]>;
  assistantTurns: Array<[string, AssistantTurn]>;
  isThinking: boolean;
  currentGroupId: string | null;
  currentTurnId: string | null;
  lastActivityAt: number;
  activeTurnToolIds: string[];
  attentionState: AttentionState;
  errorMessage: string | null;
  // Fields marked optional below are absent in an older host's snapshot.
  errorCode?: string | null;
  errorKind?: string | null;
  errorFrom?: SessionChatState['errorFrom'];
  stallWarning?: { retryInMs: number; willRetry: boolean; reason?: string } | null;
  // Serialized: a parked turn is the host's condition, so a reconnecting phone still sees the
  // card. Clock skew makes the elapsed time approximate there.
  stalledSince?: number | null;
  unfinishedReply?: SessionChatState['unfinishedReply'];
  lastBufferActivityAt: number;
  compactionPending: { id?: string; startedAt: number; beforeContextTokens: number | null; awaitsResult?: boolean; hostOwned?: boolean } | null;
  // Serialized: it describes the session's window, not one client's view.
  contextUsedOverride?: number | null;
  modelState?: import('../../shared/engine-types').EngineModelState | null;
  modelInfo?: { modelId: string; sizeBytes: number | null } | null;
  modelLoadedBytes?: number | null;
  modelLoadExpectedMs?: number | null;
  modelUnloadReason?: string | null;
  modelEverResident?: boolean;
  seenUuids?: string[];
  // Serialized so a same-origin reload keeps its rows.
  queuedMessages?: Array<{ queueId: string; content: string; timestamp: number }>;
  history?: { cursor: PageCursor | null; hasMore: boolean; loading: boolean };
  // Missing totals come back empty.
  totals?: SessionTotals;
  sessionContext?: SessionContext | null;
  ccBackgroundOutcomes?: Record<string, import('../../shared/types').CcBackgroundRun>;
  backgroundCommands?: import('./background-commands').BackgroundCommands;
  browserAsk?: import("../../shared/browser-types").BrowserPrompt | null;
  mediaAsk?: import("../../shared/media-types").MediaAskFact | null;
  peerDeliveries?: Record<string, import('../../shared/peer-delivery').PeerDeliveryState>;
  workflowRuns?: Record<string, import('../../shared/workflow-plan').WorkflowProgress>;
  runningWork?: import('../../shared/running-work').RunningWork;
}

export interface SerializedChatState {
  sessions: Array<[string, SerializedSessionChatState]>;
}

export function serializeChatState(state: ChatState): SerializedChatState {
  const sessions: Array<[string, SerializedSessionChatState]> = [];
  for (const [sessionId, s] of state) {
    sessions.push([
      sessionId,
      {
        // The failure card is on-screen only; a copy for another screen must not carry it.
        timeline: s.timeline.some((e) => e.kind === 'control-failure') ? s.timeline.filter((e) => e.kind !== 'control-failure') : s.timeline,
        toolCalls: Array.from(s.toolCalls.entries()),
        toolGroups: Array.from(s.toolGroups.entries()),
        assistantTurns: Array.from(s.assistantTurns.entries()),
        isThinking: s.isThinking,
        currentGroupId: s.currentGroupId,
        currentTurnId: s.currentTurnId,
        lastActivityAt: s.lastActivityAt,
        activeTurnToolIds: Array.from(s.activeTurnToolIds),
        attentionState: s.attentionState,
        errorMessage: s.errorMessage,
        errorCode: s.errorCode,
        errorKind: s.errorKind,
        ...(s.errorFrom ? { errorFrom: s.errorFrom } : {}),
        stallWarning: s.stallWarning,
        stalledSince: s.stalledSince,
        ...(s.unfinishedReply ? { unfinishedReply: s.unfinishedReply } : {}),
        lastBufferActivityAt: s.lastBufferActivityAt,
        compactionPending: s.compactionPending,
        contextUsedOverride: s.contextUsedOverride,
        modelState: s.modelState,
        modelInfo: s.modelInfo,
        modelLoadedBytes: s.modelLoadedBytes,
        modelLoadExpectedMs: s.modelLoadExpectedMs,
        modelUnloadReason: s.modelUnloadReason,
        modelEverResident: s.modelEverResident,
        seenUuids: Array.from(s.seenUuids),
        queuedMessages: s.queuedMessages,
        // An in-flight fetch belongs to the client that started it: inheriting loading:true would
        // stop this one fetching again.
        history: { ...s.history, loading: false },
        totals: s.totals,
        sessionContext: s.sessionContext,
        ccBackgroundOutcomes: s.ccBackgroundOutcomes,
        backgroundCommands: s.backgroundCommands,
        browserAsk: s.browserAsk ?? null,
        mediaAsk: s.mediaAsk ?? null,
        ...(s.peerDeliveries ? { peerDeliveries: s.peerDeliveries } : {}),
        ...(s.workflowRuns ? { workflowRuns: s.workflowRuns } : {}),
        ...(s.runningWork ? { runningWork: s.runningWork } : {}),
      },
    ]);
  }
  return { sessions };
}

export function deserializeChatState(s: SerializedChatState): ChatState {
  const result: ChatState = new Map();
  for (const [sessionId, ser] of s.sessions) {
    result.set(sessionId, {
      timeline: ser.timeline,
      toolCalls: new Map(ser.toolCalls),
      toolGroups: new Map(ser.toolGroups),
      assistantTurns: new Map(ser.assistantTurns),
      isThinking: ser.isThinking,
      // Remote hydration must not revive a request that may already have ended.
      inProgressUsage: null,
      usageProgressAt: 0,
      usageProgressUuid: null,
      currentGroupId: ser.currentGroupId,
      currentTurnId: ser.currentTurnId,
      lastActivityAt: ser.lastActivityAt,
      activeTurnToolIds: new Set(ser.activeTurnToolIds),
      attentionState: ser.attentionState,
      // The `??` defaults below cover an older host's snapshot.
      errorMessage: ser.errorMessage ?? null,
      errorCode: ser.errorCode ?? null,
      errorKind: ser.errorKind ?? null,
      ...(ser.errorFrom ? { errorFrom: ser.errorFrom } : {}),
      stallWarning: ser.stallWarning ?? null,
      stalledSince: ser.stalledSince ?? null,
      ...(ser.unfinishedReply ? { unfinishedReply: ser.unfinishedReply } : {}),
      browserAsk: ser.browserAsk ?? null,
      mediaAsk: ser.mediaAsk ?? null,
      // Not serialized: a hydrating client is not mid-prefill, and nothing would clear a stale
      // "Reading your prompt…".
      promptProcessing: null,
      lastOutputAt: null,
      lastBufferActivityAt: ser.lastBufferActivityAt,
      compactionPending: ser.compactionPending,
      contextUsedOverride: ser.contextUsedOverride ?? null,
      modelState: ser.modelState ?? null,
      modelInfo: ser.modelInfo ?? null,
      modelLoadedBytes: ser.modelLoadedBytes ?? null,
      modelLoadExpectedMs: ser.modelLoadExpectedMs ?? null,
      modelUnloadReason: ser.modelUnloadReason ?? null,
      modelEverResident: ser.modelEverResident ?? false,
      seenUuids: new Set(ser.seenUuids ?? []),
      queuedMessages: ser.queuedMessages ?? [],
      modelAnnounced: null,
      history: ser.history
        ? { cursor: ser.history.cursor ?? null, hasMore: !!ser.history.hasMore, loading: false }
        : { cursor: null, hasMore: false, loading: false },
      totals: ser.totals ?? emptyTotals(),
      sessionContext: ser.sessionContext ?? null,
      ccBackgroundOutcomes: ser.ccBackgroundOutcomes ?? {},
      backgroundCommands: ser.backgroundCommands ?? {},
      ...(ser.peerDeliveries ? { peerDeliveries: ser.peerDeliveries } : {}),
      ...(ser.workflowRuns ? { workflowRuns: ser.workflowRuns } : {}),
      ...(ser.runningWork ? { runningWork: ser.runningWork } : {}),
    });
  }
  return result;
}

/** Header of a host-injected specialist report (TranscriptEvent.data.injectedMeta). */
export type { InjectedMeta };
