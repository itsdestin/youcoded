import { ChatMessage, ToolCallState, ToolGroupState, type AttentionState, type SpecialistRunView, type ShellRunView, type PageCursor, type TranscriptEvent, type SessionContext, type SessionContextSkill, type SessionContextText, type FloorStop, type InjectedMeta } from '../../shared/types';
import { emptyTotals, type SessionTotals } from './session-totals';
import type { QueuedItem } from '../../shared/session-live-types';
// Re-export so test files and future consumers can import these types from
// chat-types directly, without reaching into the shared/types boundary.
export type { ToolCallState, AttentionState };

/** One answer on a parser-detected prompt card (serialized: remote clients and
 *  Android receive the same shape). */
interface PromptButtonSpec {
  label: string;
  input: string;
  submitInput?: string;
  pick?: { signature: string; index: number };
}

export interface InteractivePrompt {
  promptId: string;
  title: string;
  description?: string; // Contextual text explaining the prompt (e.g., resume trade-offs)
  // `input` is the keystroke(s) that pick this option — a bare digit for CC's
  // numbered menus. `submitInput` is a rare SECOND write (older builds' state
  // only; nothing in this build creates it); arrows and `\r` must never share one write.
  // `pick` = a menu with no printed numbers: answered by verified navigation
  // (state/ink-menu-driver.ts), never by a fixed keystroke. See
  // parser/ink-select-parser.menuToButtons.
  buttons: PromptButtonSpec[];
  /** The button Claude Code itself highlights (its ❯ cursor) when the card
   *  appears — where the card's keyboard focus starts, so Enter means what it
   *  means in the terminal. Absent = the card's own rule (recommended, else first). */
  defaultIndex?: number;
  completed?: string; // label of the selected option, if completed
}

// Sentinel promptId for the "See previous messages" affordance. It rides the
// `prompt` timeline kind so ChatView can render it, but it is NOT an interactive
// menu waiting on the user — so the pty-input send gate must NOT treat it as a
// pending interaction (see hasPendingInteraction). One constant, four call
// sites (chat-reducer push + filter, ChatView render, pty-input-gate skip), so
// the magic string can't drift. Fix 2026-07-17: it was silently locking chat on
// every resumed session.
export const HISTORY_EXPAND_PROMPT_ID = '_history_expand';

// --- Assistant turn types ---

export type AssistantTurnSegment =
  | { type: 'text'; content: string; messageId: string;
      // Native runtime streams text as per-token deltas merged by partId
      // (same semantics as reasoning). CC's transcript path sends whole
      // blocks with no partId — those keep appending as separate segments.
      partId?: string; sourceUuid?: string; sourceTimestamp?: number; lastSourceUuid?: string; lastSourceTimestamp?: number;
      /** Claude Code's error label when CC wrote this text itself (card #236). */
      apiError?: string }
  // Reasoning / extended-thinking content with a text payload. The native
  // harness (Phase 2) streams these for thinking models; CC's transcript
  // path may also carry thinking text in future. Rendered as a collapsible
  // disclosure attached to the next text bubble. Reasoning streams as
  // per-token deltas merged into one segment by partId — UNLIKE the text
  // path, which appends each whole block as its own segment.
  | { type: 'reasoning'; content: string; messageId: string; partId?: string;
      sourceUuid?: string; sourceTimestamp?: number; lastSourceUuid?: string; lastSourceTimestamp?: number }
  | { type: 'tool-group'; groupId: string }
  // WHY: a divider can occur inside one still-running logical reply. Keeping
  // its position in the segment stream prevents later output overtaking it.
  | { type: 'system-marker'; marker: SystemMarker }
  // Plan mode: ExitPlanMode tool's `input.plan` surfaced as its own bubble so
  // users see the full plan markdown in chat, not just the approval buttons.
  // Linked to the tool via toolUseId so the reducer can dedup across re-emits.
  | { type: 'plan'; messageId: string; toolUseId: string; content: string; planFilePath?: string; allowedPrompts?: unknown };

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Native runtime only: output tokens / stream seconds (from turn-complete).
   *  Absent for CC turns. Feeds the StatusBar native speed chip (Task 12). */
  tokensPerSecond?: number;
  /** Native runtime only: the session's REAL context window (resolved in main,
   *  Task 4/5), carried on the turn-complete payload. Feeds the StatusBar native
   *  context % chip (Task 12). Constant per session; absent for CC turns. */
  contextLength?: number | null;
  /** Native runtime only: tokens OCCUPYING the window after this turn (last
   *  step's prompt + its output). Drives the context pill; inputTokens cannot,
   *  because it sums across steps and re-counts history each time. */
  contextUsedTokens?: number;
  /** Transient harness measurement, not a completed transcript. Missing context
   *  cannot use the legacy in+out fallback on this cumulative progress. */
  liveProgress?: true;
  /** Native runtime only: USD for THIS turn, priced in main at the model that
   *  ran it (spec §5). null = the model has no published price; ABSENT = no
   *  pricing information at all (a CC turn). Without this field a priced turn
   *  could not reach the session totals at all — App.tsx forwards the whole
   *  usage object, so widening the TYPE is what lets the number through. */
  costUsd?: number | null;
  /** Native runtime only: the turn ran on a model that costs nothing (a local
   *  engine, or a rate card of zeroes). Distinct from an absent costUsd —
   *  see session-totals.ts's anyFree/anyUnpriced. */
  free?: boolean;
}

export interface AssistantTurn {
  id: string;
  segments: AssistantTurnSegment[];
  /** WHY: explicit source rows keep in-turn chunks on the correct side of inline cards. */
  presentationReferences?: boolean;
  /** Exact terminal source identity for boundaries discovered in overlapping pages. */
  sourceCompletionUuid?: string;
  /** Epoch ms of the LATEST event in this reply (set by its first, moved forward by each later one —
   *  `touchTurnTime` in turn-time.ts). The time shown under the reply. */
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

/** The single definition of "a stopReason worth surfacing" — `end_turn` is the
 *  normal completion and carries no signal. Lives HERE (not in a component) so
 *  the reducer's turn-complete mint gate and the render gates below share one
 *  predicate: a minted turn the gates drop, or a droppable turn that mints,
 *  is exactly the divergence that shipped the empty_response footer as dead
 *  code once (PR #324 review). */
/** Endings where the task is not done and the chat offers Keep going (the same row as the step limit):
 *  the step limit, a reply cut off at its length limit, thinking that used the whole allowance, an empty reply. */
export function canKeepGoing(reason: string | null | undefined): boolean {
  return reason === 'max_steps' || reason === 'max_tokens' || reason === 'thinking_exhausted' || reason === 'empty_response';
}

export function abnormalStopReason(reason: string | null | undefined): boolean {
  return !!reason && reason !== 'end_turn';
}
/** Timeline render gate shared by ChatView (main window and buddy): a segment-less
 *  turn renders only when it carries
 *  an abnormal stopReason — its footer row is the whole fix for the
 *  empty_response bug (a fully-contentless turn must not end in unexplained
 *  silence). All other segment-less turns drop. */
export function shouldRenderAssistantTurn(turn: AssistantTurn | undefined): turn is AssistantTurn {
  if (!turn) return false;
  return turn.segments.length > 0 || abnormalStopReason(turn.stopReason);
}

// Snapshot of session stats + rate limits captured when /cost or /usage was typed.
// Point-in-time — never auto-updates. The live view lives in the status bar.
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
  /** Utilization of the Claude SUBSCRIPTION, as a PERCENT (0-100) — the unit
   *  the cache file uses (~/.claude/.usage-cache.json → "utilization": 42) and
   *  the unit the status bar prints. NOT a 0-1 ratio. */
  fiveHourUtilization: number | null;
  fiveHourResetsAt: string | null;
  sevenDayUtilization: number | null;
  sevenDayResetsAt: string | null;
  /** Plan windows that are neither 5 hours nor 7 days long, each with its
   *  length in minutes (a free ChatGPT plan reports one 30-day window and no
   *  others — words deck W-2 = a, 2026-09-05). Absent, not empty, when the
   *  plan has none; the card draws them after the two bars above. */
  otherWindows?: Array<{ utilization: number; resets_at: string; minutes: number }>;
  /** Whose windows the four fields above are: the Claude subscription (the
   *  default, and the only plan before 2026-09-04) or the ChatGPT plan a
   *  native session is bound to, or the Antigravity plan's limits for the chat's
   *  group of models. The card names the plan in its scope line. */
  subscriptionPlan?: 'claude' | 'chatgpt' | 'antigravity';

  // --- Native (YouCoded-runtime) sessions (spec §10) ---
  // A native session runs no Claude Code statusline, so the fields above are
  // filled from this app's own per-turn accounting instead. These three say
  // where the numbers came from and how complete they are, so the card can be
  // honest about both rather than guessing.

  /** True when the session figures above came from this app's own per-turn
   *  totals rather than from Claude Code's statusline. Gates the "Counts this
   *  session so far, including specialists." sentence — a promise this app can
   *  only make about numbers it counted itself. */
  countsFromSessionTotals?: boolean;
  /** True when some counted work ran on a METERED model whose provider
   *  publishes no rate, so the cost above (if any) leaves that work out.
   *  Distinct from work that is FREE to run — a local model has nothing to
   *  charge, which is not the same as a missing price and must never be
   *  worded as one. */
  costIsPartial?: boolean;
  /** How many specialist runs are folded into the session figures. */
  specialistRuns?: number;
}

// Step 3 (2026-08-17, broadened "context transparency"): what the native harness
// began the session with — a full accounting of the assistant's starting
// context, truncated or not. The session-start panel renders this at the top of
// every session (local or cloud), so the user can see the system prompt,
// project instructions (as truncated), skills, and tools the assistant was
// given — with outlinks to the real files.
//
// Every "was there a truncation" question is answered by a sub-field: an
// all-null record is a session that started with everything fully loaded.
//
// This REPLACES the truncation-only record (2026-08-17 v1): the banner could
// only say "something was cut". The panel can account for everything, and
// truncation falls out naturally as the difference between the raw file and the
// truncated copy shown.
// MOVED to shared/types.ts on 2026-09-10, when main started building it: the
// harness is the only thing that knows what a session was given, and a renderer
// type main has to import is the wrong way round. Re-exported here so the
// components that already import it from chat-types keep working.
export type { SessionContext, SessionContextSkill, SessionContextText };

// Thin divider entry — shown when a slash command produced a side-effect
// worth marking in the conversation history (e.g. /clear, /compact).
// Permanent so the user can scroll back and see that "these messages end here."
export interface SystemMarker {
  id: string;
  timestamp: number;
  label: string;                                // e.g. "Conversation cleared"
  variant?: 'clear' | 'compact' | 'info' | 'model'; // For styling hooks
  // Optional long-form text the marker can reveal on click. Currently only
  // set on compact markers — the actual conversation summary CC produced.
  summary?: string;
  // Native compaction only: the user message that opens the kept recent tail
  // (null = unknown). Present → archive-boundary.ts dims only entries above it.
  retainedFromUuid?: string | null;
}

// /copy [N] picker — shown inline when the Nth assistant turn has multiple
// copyable units (full response + code blocks). Temporary; removed on click or cancel.
export interface CopyPickerOption {
  id: string;
  label: string;       // e.g. "Full response", "Code block 1 (python)"
  preview: string;     // First ~80 chars for button subtitle
  content: string;     // The actual text to copy
}

export type TimelineEntry =
  // pending: true means the bubble was added optimistically by USER_PROMPT and
  // is waiting for a matching TRANSCRIPT_USER_MESSAGE to confirm. When transcript
  // catches up, it consumes the oldest matching pending entry (clears the flag)
  // rather than dedup'ing via content-match against the last 10 entries (which
  // silently dropped legitimate rapid-fire duplicates like "yes yes yes").
  // Task 12: a queued send NO LONGER writes a timeline entry at all (see
  // SessionChatState.queuedMessages below) — a queued message only ever joins
  // the timeline via TRANSCRIPT_USER_MESSAGE's no-pending-match fallback, which
  // appends it at the true (end-of-timeline) position once the host actually
  // drains it. This replaces the Task 3/11 `queued`/`queueId` fields, which
  // let a queued bubble render mid-timeline at enqueue time — landing above
  // content from the still-streaming prior turn ("assistant responding to
  // itself"). See docs/active — Task 12 brief.
  // `injected` (2026-08-16): set when the host, not the user, wrote this
  // user-role turn — today only 'specialist-report' (a background specialist's
  // delivered report, or a host follow-up note, harness-session.ts runNotice).
  // ChatView (main window and buddy) draw such an entry as a compact, collapsed
  // SpecialistReportCard — never as the user's own bubble and never as a
  // full-width message: the text is what the PARENT MODEL reads, and putting
  // it in the chat as anyone's words showed text nobody actually said
  // (Destin, 1b hands-on: "these reports just shouldn't be rendering at all
  // in chat … should only register as a task completion toolcard").
  // `injectedMeta` is the structured header (who/what/status/steps).
  // `uuid` (remote access batch 2): the transcript line this entry was confirmed or
  // created from. A hydrate uses it to tell an echo the phone has not applied yet from
  // older history the two copies simply loaded to different depths.
  // `sendId` / `sendNote` (one-core R5-4b): the screen's id for a message it sent, and what it knows about whether the computer got it while no echo has
  // arrived (`unsure` = could not tell, `not-sent` = the computer's record shows it never arrived). Both are dropped when the transcript confirms the
  // bubble, so a note can never outlive the doubt it describes.
  // `sendTransport: 'queue'` = a Claude Code send handed to the host queue (never given the terminal's retry Enter); `boundUuid` = the transcript line the
  // host says it became, so the bubble is confirmed by identity even when Claude Code recorded different words.
  // `sendStale` (2026-11-18): the screen gave up waiting for this bubble's echo (stale-sends.ts). It stays pending, so a late echo still
  // confirms it, but it is no longer held at the bottom under every later reply (appendAbovePending). `sentAfterTurn`: the reply it was
  // drawn after ('' = none), where a settled bubble goes back to (local-user-message.ts).
  | { kind: 'user'; message: ChatMessage; pending?: boolean; injected?: string; injectedMeta?: InjectedMeta; uuid?: string; sendId?: string; sendTransport?: 'direct' | 'pty' | 'queue'; boundUuid?: string; sendNote?: 'unsure' | 'not-sent'; sendNoteDismissed?: boolean; sendRefused?: true; sendStale?: true; sendAccepted?: true; sentAfterTurn?: string }
  | { kind: 'assistant-turn'; turnId: string; afterMarkerId?: string }
  | { kind: 'prompt'; prompt: InteractivePrompt }
  // /cost and /usage render a snapshot card inline. Permanent (not dismissible).
  | { kind: 'usage-card'; snapshot: UsageSnapshot }
  // Thin "Conversation cleared" / "Compacted" dividers
  | { kind: 'system-marker'; marker: SystemMarker }
  // A user-invoked skill (/skill-name). Renders as the compact card the assistant
  // side already uses for the Skill tool — NOT as a user bubble, because the
  // instructions can run to tens of thousands of characters. `skillPath` makes
  // the card open the real SKILL.md in the artifact viewer.
  | { kind: 'skill-invocation'; id: string; skillId: string; displayName: string; args?: string; skillPath?: string; timestamp: number }
  // Spinner card while /compact (or resume-from-summary) is running
  | { kind: 'compacting'; id: string; startedAt: number }
  // /copy picker when the target turn has multiple copyable blocks
  | { kind: 'copy-picker'; id: string; options: CopyPickerOption[] }
  // "Couldn't compact / clear this conversation" card (waiting-notice T4). DATA ONLY: the words and the Try again button are drawn
  // by the renderer from `op`, so the entry holds nothing that cannot be serialised. `detail` is the computer's own reason, shown only
  // folded under "Details". On screen only: it is never written to the record and never copied between screens (serializeChatState).
  | { kind: 'control-failure'; id: string; op: ControlFailureOp; why?: ControlFailureWhy; detail?: string; clearsBefore?: string[] };

export type ControlFailureOp = 'compact' | 'clear';
/** The two compact failures with their own approved sentence, and `unanswered` (a clear whose answer never came, so nobody can say
 *  whether it worked); anything else is the plain "Couldn't …" line. */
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
  /** Host event timestamp watermark for progress/terminal/heartbeat ordering. Infinity closes an unstamped terminal lane until a recorded new user turn. */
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
   * Drives the chat-view "is something wrong?" banner. Default 'ok' means
   * render the normal ThinkingIndicator (when isThinking). Anything else
   * surfaces an AttentionBanner with state-specific copy. Set by the PTY
   * buffer classifier (useAttentionClassifier) or by SESSION_PROCESS_EXITED.
   * Reset to 'ok' on any transcript activity or endTurn().
   */
  attentionState: AttentionState;
  /**
   * Human-readable provider error backing the 'error' AttentionBanner —
   * native sessions only. Set by NATIVE_SESSION_ERROR (from a 'session-error'
   * transcript event), cleared by endTurn() and by the next USER_PROMPT.
   */
  errorMessage: string | null;
  /**
   * Which known failure `errorMessage` is, when main could tell (e.g.
   * 'openrouter-key-rejected', 'openrouter-credit-short'). WHY: the banner picks
   * its action button from this instead of pattern-matching the sentence —
   * optional and additive like sync's `errorCode`, so a message without one
   * still renders as it always did. Set and cleared alongside errorMessage.
   */
  errorCode: string | null;
  /**
   * What KIND of failure (temporary | account | too-long | blocked | unknown,
   * main/providers/provider-failure.ts), so the card offers the right way
   * forward. Native only; null from an older host. Set/cleared with errorCode.
   */
  errorKind: string | null;
  /**
   * Native sessions only. Set when the streaming watchdog detects the provider
   * has gone silent (no chunk for ~60s). Drives ThinkingIndicator's "This is
   * taking a while… Retrying in Ns" countdown. `willRetry` is true when the
   * harness will auto-retry the stalled step at countdown-end (nothing had
   * streamed yet), false when it will surface a session-error instead. Set by a
   * `stallWarning`-bearing TRANSCRIPT_THINKING_HEARTBEAT; cleared (→ null) by any
   * subsequent activity (a plain heartbeat, reasoning/text delta) and by endTurn().
   */
  stallWarning: { retryInMs: number; willRetry: boolean; reason?: string } | null;
  /** When the stalled card was first shown, on THIS client's clock — the
   *  count-up's origin. Null whenever the turn is not parked. Stamped on the
   *  first `stalled` heartbeat and left alone by later ones, so the elapsed
   *  time never resets while the card is up. */
  stalledSince: number | null;
  /** Helper run records that arrived before their card existed, keyed by the
   *  helper's childId (latest record only). Applied the moment a matching card
   *  appears — see chat-reducer.ts `applyParkedSpecialistRuns`. Transient:
   *  never serialized; absent means nothing is waiting. */
  parkedSpecialistRuns?: Map<string, SpecialistRunView>;
  /** Native background-shell records that arrived before their Bash card existed,
   *  keyed by the launching toolUseId (latest only) — the shell twin of
   *  `parkedSpecialistRuns` (audit D1: they used to be dropped, so a card on an
   *  older page never learned its command had ended). Applied by
   *  chat-reducer.ts `applyParkedShellRuns`. Transient: never serialized. */
  parkedShellRuns?: Map<string, import('../../shared/types').ShellRunView>;
  /**
   * Native runtime: the model is READING the prompt (prefill), not hanging. Set
   * by a `promptProcessing`-bearing heartbeat and cleared the moment prefill ends
   * — by the first assistant text or reasoning, by a new user turn, and by
   * endTurn() — so it lives exactly as long as the pre-first-token wait. It
   * deliberately SURVIVES a stall-warning heartbeat, because that warning is
   * about this prefill and nulling it would blank the progress readout at the
   * moment the user most needs to see it advancing.
   *
   * (This comment used to claim "cleared by any other event", which was never
   * true: only two reducer cases ever wrote the field. The stale value resurfaced
   * mid-generation. Corrected with the fix, 2026-07-28.) Local models can spend
   * minutes here on a long prompt, and an idle spinner is indistinguishable from
   * a hang — which is what made the stall watchdog's false alarm so alarming.
   */
  promptProcessing: { promptTokens: number; budgetMs: number; source?: 'prompt' | 'tool-output'; processed?: number; cached?: number; etaMs?: number | null; timeMs?: number } | null;
  /**
   * When visible assistant OUTPUT last arrived (text or reasoning delta) — as
   * distinct from lastActivityAt, which any event bumps. The thinking indicator
   * hides while this is fresh: a bubble filling with tokens already proves the
   * model is alive, and a spinner next to it is noise. null until the first
   * output of the session.
   */
  lastOutputAt: number | null;
  /**
   * Wall-clock of the last non-spinner buffer change (set by classifier).
   * Used to distinguish "spinner is ticking but nothing else is changing"
   * from "buffer is actively producing new output."
   */
  lastBufferActivityAt: number;
  /**
   * Compaction in flight — set by /compact (typed or resume-from-summary click),
   * cleared by transcript-shrink event OR first turn-complete after pending was set
   * (resume-from-summary writes to a NEW file, so shrink on the old file never fires).
   * Holds the pre-compaction contextTokens count so COMPACTION_COMPLETE can compute
   * how much was freed.
   */
  compactionPending: { id?: string; startedAt: number; beforeContextTokens: number | null; awaitsResult?: boolean; hostOwned?: boolean } | null;
  /**
   * Native sessions only. Tokens occupying the model's window after the last
   * HISTORY REWRITE that happened outside a turn — a /compact or a /clear.
   *
   * WHY it exists: the native context gauge is derived from the usage stamped on
   * the last COMPLETED turn, and neither of those two runs a turn. The chip
   * therefore kept showing the pre-compaction window until the user happened to
   * send another message, and after /clear it could sit at "3% remaining" over an
   * empty conversation (Destin, 2026-09-16). The harness re-bases its own figure
   * and ships it on the rewrite's event; this holds it until a real measurement
   * replaces it.
   *
   * Cleared by TRANSCRIPT_TURN_COMPLETE: a completed turn carries a MEASURED
   * prompt-token count, which always beats a re-based one, so the override must
   * not outlive the first turn after the rewrite.
   */
  contextUsedOverride: number | null;
  /**
   * Native (local-model) sessions only. Residency of the session's bound model,
   * pushed from main (native:model-state). Drives ChatView's ModelLoadingBar:
   * 'sleeping'/'unloaded' → "Model unloaded to save memory · [Reload model]";
   * 'loading' → the loading indicator (size + spinner). null = not a native
   * session (or state not yet known). Separate from attentionState on purpose —
   * this is engine model residency, not turn/thinking state.
   */
  modelState: import('../../shared/engine-types').EngineModelState | null;
  /** Bound model id + size for the banner copy (from native:model-state). */
  modelInfo: { modelId: string; sizeBytes: number | null } | null;
  /** While modelState==='loading': bytes resident in RAM so far, for the
   *  "N GB / M GB" progress bar. null when not loading / progress unavailable. */
  modelLoadedBytes: number | null;
  /** While loading with no byte measurement: past loads' duration here (ms). */
  modelLoadExpectedMs: number | null;
  /** True once this session's model has been seen fully 'loaded' at least once.
   *  Distinguishes "unloaded because it slept after use" (→ show the Reload
   *  prompt) from "unloaded because it hasn't finished its FIRST load yet" (a
   *  fresh session eager-loading → show the loading bar, never a reload prompt).
   *  Without this, a brand-new session flashes "Model unloaded · Reload" in the
   *  race window before the eager load flips the poll to 'loading'. */
  modelEverResident: boolean;
  /**
   * UUIDs of transcript lines already applied to the timeline — the dedup key
   * for the two append-prone event types (TRANSCRIPT_USER_MESSAGE and
   * TRANSCRIPT_ASSISTANT_TEXT). A renderer-crash reload replays every session's
   * transcript from disk WHILE the live transcript:event stream is still
   * delivering; an event present in both streams must collapse to one entry.
   * (tool-use/result/turn-complete are absorbed by Map.set on toolUseId and
   * don't need this.) CC lines carry a stable uuid; native events each get a
   * fresh randomUUID, so this never collapses distinct native streaming deltas
   * — only a genuine replay/live overlap of the identical event.
   */
  /**
   * Perf cycle 2 — paged history. `cursor` is the opaque handle for the NEXT
   * (older) page; `hasMore` false means the beginning of the conversation is on
   * screen; `loading` is the one-in-flight-page guard that makes paging
   * idempotent (a second request for the same page can never start).
   */
  history: { cursor: PageCursor | null; hasMore: boolean; loading: boolean; hydrated?: boolean };
  seenUuids: Set<string>;
  /**
   * Task 12: messages the native host FIFO'd behind an in-flight turn
   * (NativeSendResult status 'queued'), rendered by QueuedMessagesStrip
   * docked at the bottom of the chat area — NOT in the timeline (see
   * TimelineEntry's 'user' arm WHY comment for the bug this replaces).
   * A queued message leaves this list one of two ways: (1) the host drains
   * it and TRANSCRIPT_USER_MESSAGE's no-pending-match fallback removes the
   * oldest content-matching entry as it appends the confirmed timeline entry
   * (chat-reducer.ts), or (2) the strip's Cancel/Edit invokes
   * native:queue-remove and dispatches QUEUED_MESSAGE_REMOVED directly (on
   * both the success AND too-late paths — see App.tsx handleCancelQueued/
   * handleEditQueued). content is the same display string the bubble would
   * have shown, so the drain-side removal can content-match it.
   */
  queuedMessages: QueuedItem[];
  /**
   * The model the computer last said this session switched to, until a reply proves it (one-core R5-4a). WHY: the chip's model was worked
   * out from the newest assistant turn, so every screen but the one that picked a model showed the old one until the next reply.
   * The host now announces `/model` and picker changes (`session:live`, kind `model`); this holds the announcement and
   * `useActiveSessionModel` prefers it. `turnId` is the turn in flight when it arrived (null when idle): that turn's remaining text
   * still carries the OLD model and must not undo the announcement; the first reply of a LATER turn replaces it with the model that
   * really answered. Not serialized: it describes the live session only.
   */
  modelAnnounced: { model: string; turnId: string | null } | null;

  /** Session-so-far totals for the status bar and /usage (spec §2). Accumulated
   *  as events arrive rather than walked on demand — see session-totals.ts for
   *  why, and for exactly what is counted. */
  totals: SessionTotals;
  /**
   * Step 3 (2026-08-17, broadened): the session's STARTING context — model,
   * window, system prompt, project instructions (as truncated), skills, tools,
   * dropped MCP servers. Null = the host hasn't reported it yet. Lives here
   * (not a timeline entry) so it survives resume — the accounting is a fact
   * about the session's prompt, which is rebuilt on resume. Set by the
   * SESSION_CONTEXT action (native session start / resume). Drives the
   * session-start context panel + the "Context was trimmed" banner.
   */
  sessionContext: SessionContext | null;
  /**
   * Claude Code background-task end states seen so far, keyed by BOTH the
   * launching toolUseId and each task id. WHY kept apart from the cards
   * (2026-09-24): history arrives newest page first, so a helper's "finished"
   * notice is often read before the older page holding the card that launched
   * it. The launch receipt looks here and settles at once instead of spinning
   * forever. Seeded into and merged out of each page's scratch replay the same
   * way seenUuids is. Tiny — one entry per background task.
   */
  ccBackgroundOutcomes: Record<string, import('../../shared/types').CcBackgroundRun>;
  /** The "Background" chip's list: every background command / watcher of this
   *  session, independent of which cards are loaded. See state/background-commands.ts. */
  backgroundCommands: import('./background-commands').BackgroundCommands;
  /** The assistant's last "Notify user" call since the person last spoke (state/notify-fact.ts). WHY a fact of its own: a walk of
   *  `toolCalls`, which never shrinks, would run on every change (performance.md rule 4). Absent = none. */
  latestNotify?: { toolUseId: string; needsAnswer: boolean } | null;
  /** The Browser's open approval card for this conversation (host's `session:live browser-ask`); a phone draws its card from this. Absent = none. */
  browserAsk?: import('../../shared/browser-types').BrowserPrompt | null;
  /** The media money card this conversation is waiting on (host's `session:live media-ask`, card #267), or null/absent = none. Every window and a phone draw the same card from it. */
  mediaAsk?: import('../../shared/media-types').MediaAskFact | null;
  /** What became of each message Claude sent to another session, by SendMessage's `msg_id` (state/peer-delivery-fact.ts).
   *  A map, not a field on the card: a newer history page's notice can arrive before the older page holding the card. Absent = none. */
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
    promptProcessing: null,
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
  // Replaces the entire ChatState Map with a deserialized snapshot. Fired once
  // per remote-access connect so browser clients get the full chat history
  // immediately rather than rebuilding it from replayed transcript events.
  /** Dev workbench only (workbench/seed-chat.ts): timelines built by replaying fixtures, handed in whole. */
  | { type: 'CHAT_STATE_SEEDED'; sessions: SerializedChatState }
  /** A session is about to be filled from a fresh page (main/session-open.ts): start it over, keeping rows this screen queued. */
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
  /** A past chat read on the phone became a running chat (App, past tab): its timeline moves to the new
   *  session's id as it is, so the screen does not empty and refill (Destin, 2026-12-07: "the transition
   *  from resumable to active should feel pretty much seamless"). */
  | { type: 'SESSION_STATE_MOVE'; from: string; to: string }
  | {
      type: 'USER_PROMPT';
      sessionId: string;
      content: string;
      timestamp: number;
      // Exact attached-file paths (see ChatMessage.attachments) — lets the
      // bubble render pills for paths with spaces that regex detection misses.
      attachments?: string[];
      /** This screen's id for the send (one-core R5-4b), so the bubble can say whether the computer got it. */
      sendId?: string;
      /** Direct/uncertain sends must never receive the terminal's automatic Enter retry. */
      sendTransport?: 'direct' | 'pty' | 'queue';
      /** The bubble only, no turn: a past chat's first message, drawn before the chat is running (Destin,
       *  2026-12-07: "the thinkign spinner definitely doesn't make sense to show if the session isnt active").
       *  The restarted chat's real send of the same sendId starts the turn. */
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
    }
  | {
      // What the computer's record said about an unconfirmed send (one-core R5-4b): `unsure`, `not-sent`, or null (it was received: no note).
      type: 'SEND_NOTE';
      sessionId: string;
      sendId: string;
      note: 'unsure' | 'not-sent' | null;
      /** With note null: the person pressed Dismiss — hide the note, keep the bubble, and never re-add an "unsure" one. */
      dismissed?: true;
    }
  | {
      // The screen stopped waiting for these sent bubbles' echo (stale-sends.ts): each is settled, noted or released from the bottom.
      type: 'SENDS_STALE';
      sessionId: string;
      /** `message.id` of each stale bubble (not every bubble has a sendId). */
      messageIds: string[];
      /** The clock the hook judged ages by, so the reducer stays pure. */
      now: number;
    }
  | {
      // "Send again": the unconfirmed bubble goes, and the same words go out as a new send with its own bubble (one-core R5-4b).
      type: 'SEND_DISCARD';
      sessionId: string;
      sendId: string;
    }
  | {
      // One-core R5-4a: the host's queue of waiting messages as it is NOW (a snapshot, `session:live` kind `queue`). Replaces the list, so a
      // screen that missed a change, a screen that did not send the message and a screen that reconnected all end up showing the same rows.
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
      // The host took back a "Model switched to X" divider because Claude Code refused the switch (one-core R5-4a review).
      type: 'MODEL_SWITCH_RETRACT';
      sessionId: string;
      markerId: string;
    }
  | {
      // One-core R5-4a: the host announced a model change (`session:live` kind `model`); see SessionChatState.modelAnnounced.
      type: 'MODEL_ANNOUNCED';
      sessionId: string;
      model: string;
    }
  | {
      // Antigravity (slice 2b): one quiet system note in the existing divider-note shape (SystemMarker): the plan, or "context restored".
      // A note with the same markerId is REPLACED in place (the plan updates as agy revises it), never repeated.
      type: 'AGY_NOTE';
      sessionId: string;
      markerId: string;
      timestamp: number;
      label: string;
    }
  | {
      // Antigravity (slice 2b): a message sent while a turn is running waits in the existing queue strip, drawn from THIS screen (renderer-local,
      // like the legacy native FIFO rows: no sendEpoch). The recorded user line removes it by content (TRANSCRIPT_USER_MESSAGE) and the bubble
      // lands where the transcript puts it; a refused send removes it with QUEUED_MESSAGE_REMOVED.
      type: 'QUEUED_MESSAGE_ADDED';
      sessionId: string;
      queueId: string;
      content: string;
      timestamp: number;
      attachments?: string[];
    }
  | {
      // Task 12 (replaces QUEUED_PROMPT_CANCELED): removes a queuedMessages
      // entry by queueId. Dispatched from the strip's Cancel/Edit handlers on
      // BOTH outcomes of native:queue-remove — true (the id was found and
      // removed on the host) and false (too late: the host already drained
      // it) — so the strip row doesn't linger once removeQueued has run
      // either way; on the false path the row's counterpart timeline entry is
      // about to be (or already was) appended by TRANSCRIPT_USER_MESSAGE.
      // No-op if the id isn't present (already removed, or never existed).
      type: 'QUEUED_MESSAGE_REMOVED';
      sessionId: string;
      queueId: string;
    }
  | {
      // Antigravity: the send's answer came back 'delivered' for a message that waited in the strip. If its recorded line has not already removed the
      // row (and drawn the bubble), the row becomes the pending bubble now, so a delivered message is NEVER left without a bubble; if the line did
      // arrive first, the row is already gone and this does nothing.
      type: 'QUEUED_MESSAGE_SETTLED';
      sessionId: string;
      queueId: string;
      sendId: string;
      content: string;
      timestamp: number;
      attachments?: string[];
    }
  | {
      // Antigravity: main stamped this user line at send time and agy then refused the message (`message-undelivered`): take that bubble back.
      type: 'USER_LINE_RETRACTED';
      sessionId: string;
      uuid: string;
    }
  /** The host's `session:live workflow`: a running workflow's progress (state/workflow-progress-fact.ts). */
  | { type: 'WORKFLOW_PROGRESS'; sessionId: string; toolUseId: string; progress: import('../../shared/workflow-plan').WorkflowProgress }
  /** The host's `session:live running-work`: what runs in the background now (state/running-work-fact.ts). */
  | { type: 'RUNNING_WORK_CHANGED'; sessionId: string; work: import('../../shared/running-work').RunningWork }
  /** Claude Code's notice of what became of a message Claude sent to another session (state/peer-delivery-fact.ts). */
  | { type: 'PEER_DELIVERY'; sessionId: string; msgId: string; state: import('../../shared/peer-delivery').PeerDeliveryState }
  /** The host's `session:live browser-ask`: the Browser's card for this conversation, or null once it closes. */
  | { type: 'BROWSER_ASK_CHANGED'; sessionId: string; prompt: import('../../shared/browser-types').BrowserPrompt | null }
  /** The host's `session:live media-ask`: the money card for this conversation, or null once it is answered, stopped or withdrawn. */
  | { type: 'MEDIA_ASK_CHANGED'; sessionId: string; ask: import('../../shared/media-types').MediaAskFact | null }
  | {
      type: 'SHOW_PROMPT';
      sessionId: string;
      promptId: string;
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
      // Process exited — main-process session-exit event forwarded via IPC.
      // Reducer decides whether to surface 'session-died' based on exitCode
      // and whether a turn was in flight.
      type: 'SESSION_PROCESS_EXITED';
      sessionId: string;
      exitCode: number;
    }
  | {
      // Native runtime only: the session's bound model's residency changed
      // (loaded/loading/sleeping/unloaded), pushed from main. Drives the
      // ModelLoadingBar (unloaded-to-save-memory + [Reload model], loading UI).
      type: 'NATIVE_MODEL_STATE_CHANGED';
      sessionId: string;
      state: import('../../shared/engine-types').EngineModelState;
      modelId: string;
      sizeBytes: number | null;
      loadedBytes?: number | null;
      loadExpectedMs?: number | null;
    }
  | {
      // Native runtime only: a provider/stream failure ended the turn.
      // Reducer runs endTurn() then overrides attentionState to 'error' and
      // stashes the message for the AttentionBanner. Fired from a
      // 'session-error' transcript event (App.tsx / useBuddyFeed.ts).
      type: 'NATIVE_SESSION_ERROR';
      sessionId: string;
      message: string;
      /** Host event clock, when dispatched from a transcript event. */
      timestamp?: number;
      /** The session-error event's optional `errorCode` (see SessionChatState). */
      errorCode?: string;
      /** The session-error event's optional `errorKind` (see SessionChatState). */
      errorKind?: string;
      /** The failing event's uuid, for the totals dedup in the reducer. Optional
       *  because the two non-App dispatchers — the workbench fixture loader and
       *  a renderer test — raise this condition without an event to name. */
      uuid?: string;
      /** What the failed turn had already spent — same contract as
       *  TRANSCRIPT_INTERRUPT's. */
      usage?: TurnUsage;
    }
  | {
      // Step 3 (2026-08-17, broadened): the session's STARTING context, reported
      // by the native harness on session start/resume. Sets
      // SessionChatState.sessionContext — the session-start panel + the
      // "Context was trimmed" banner both render from it. null = host hasn't
      // reported yet (or reported a fully-loaded session).
      type: 'SESSION_CONTEXT';
      sessionId: string;
      context: SessionContext | null;
    }
  | {
      // Plan 2b: another device took over this session's lease. The holder side
      // ends the local turn cleanly (endTurn — attention resets to 'ok', NOT a
      // terminal error state). As of the "Moved Gate" follow-up (2026-07-14) this
      // no longer appends a timeline marker — the session is destroyed immediately
      // after, which would wipe any marker. The user-facing surface is App.tsx's
      // MovedGate, driven off the enriched 'session:moved' push. `device` is the
      // new holder's label (may be absent → generic "another device").
      type: 'SESSION_MOVED';
      sessionId: string;
      device?: string;
    }
  | {
      // Classifier-driven attention state change. Pure state write; no
      // side effects. Dispatched by useAttentionClassifier only when the
      // classifier's decision differs from the current state.
      type: 'ATTENTION_STATE_CHANGED';
      sessionId: string;
      state: AttentionState;
      /** Apply only while the session's attention is this (one-core R5-4b: the computer clears ITS "stuck" without wiping a different state). */
      onlyFrom?: AttentionState;
    }
  | {
      // Heartbeat fired when the transcript watcher sees an assistant
      // thinking block (extended-thinking models) WITHOUT a text payload —
      // a lifecycle marker only. No UI; just bumps lastActivityAt and
      // clears attentionState back to 'ok'.
      type: 'TRANSCRIPT_THINKING_HEARTBEAT';
      sessionId: string;
      usageProgress?: TurnUsage;
      uuid?: string;
      timestamp?: number;
      // Native watchdog: present → the stream has stalled; drives the
      // ThinkingIndicator countdown. Absent → a normal heartbeat that CLEARS any
      // active stall warning (activity resumed).
      stallWarning?: { retryInMs: number; willRetry: boolean; reason?: string };
      // Native watchdog stage 2: the turn is PARKED. Absent → a normal
      // heartbeat that clears the park (the stream resumed).
      stalled?: true;
      promptProcessing?: { promptTokens: number; budgetMs: number; source?: 'prompt' | 'tool-output'; processed?: number; cached?: number; etaMs?: number | null; timeMs?: number };
    }
  | {
      // Native runtime only. A manual stall Retry abandoned an attempt: remove
      // the segments it wrote from the current turn, or the re-run's deltas
      // merge into the same bubble and the user reads the sentence twice.
      type: 'NATIVE_PARTS_DROPPED';
      sessionId: string;
      partIds: string[];
    }
  | {
      // Native runtime only. The model is generating a tool call's arguments.
      // Creates (or updates) a display-only "preparing" tool card keyed by the
      // provider's REAL tool call id, so the later TRANSCRIPT_TOOL_USE — which
      // is already idempotent by toolUseId — supersedes it in place rather than
      // adding a second card.
      type: 'NATIVE_TOOL_PREPARING';
      sessionId: string;
      toolCallId: string;
      toolName: string;
      chars: number;
      // The step is being retried; withdraw this card. No-op if the id already
      // became a real tool.
      cleared?: boolean;
    }
  | {
      // Streaming reasoning chunk WITH text payload. Per-token deltas are
      // merged into a single reasoning segment by partId (UNLIKE the text
      // path, which appends whole blocks), rendered as a collapsible
      // disclosure in AssistantTurnBubble. Bumps lastActivityAt + clears
      // attentionState.
      type: 'TRANSCRIPT_ASSISTANT_REASONING';
      sessionId: string;
      uuid: string;
      text: string;
      timestamp: number;
      partId?: string;
      // Specialists 1c: set when the reasoning belongs to a specialist child
      // (stamped by the host like its text/tool events). The reducer routes it
      // into the launching Task card as a 'thinking' segment instead of the
      // parent's own reasoning bubble.
      parentAgentToolUseId?: string;
    }
  | {
      type: 'PERMISSION_REQUEST';
      sessionId: string;
      toolName: string;
      input: Record<string, unknown>;
      requestId: string;
      permissionSuggestions?: string[];
      // Specialists 1c: the ask was raised by a specialist CHILD and routed to
      // this (parent) session by child-ask-router. The reducer nests it under
      // the launching Task card (found by parentToolCallId, else by childId)
      // instead of minting a top-level card. Absent on the parent's own asks.
      specialist?: { childId: string; agentType: string; title: string; parentToolCallId?: string };
      // Native broker only: winning rule came from the destructive deny-list →
      // ToolCard shows the consequence-gated "Always allow" warning. Task 13.
      denyListed?: boolean;
      // Native broker only: the ask was forced by a path outside the session
      // folder → ToolCard HIDES "Always allow", because the engine skips the
      // rules on every later external call and could never honor the grant.
      external?: boolean;
      // Native broker only: forced by the removal-target floor (rm-target.ts),
      // which no stored rule can skip → ToolCard HIDES "Always allow" too.
      floorStop?: FloorStop;
      // Native broker only: the session's mode at ask time. 'full-auto' +
      // denyListed → ToolCard renders the safety-stop footer (spec 2026-08-12).
      permissionMode?: 'ask' | 'auto-edit' | 'full-auto';
      /** See ToolCallState.chainsHonoured. */
      chainsHonoured?: boolean;
    }
  | {
      type: 'PERMISSION_EXPIRED';
      sessionId: string;
      requestId: string;
      /** Why the ask ended. ONLY 'hook-closed' (the far end went away; Claude
       *  Code's own menu may still be live) keeps the card. Absent = resolve:
       *  keeping is the riskier behaviour, and the native broker and older
       *  remote clients never send a reason. Optional so older serialized
       *  actions still apply. */
      reason?: 'app-timeout' | 'delivery-failed' | 'hook-closed';
    }
  | {
      /** Quiet settle of a KEPT (expired) card: its menu left the terminal, or
       *  the user clicked Dismiss. No error text — nothing failed. */
      type: 'PERMISSION_CARD_RESOLVED';
      sessionId: string;
      toolUseId: string;
    }
  | {
      // Specialists 1c: the host's delegation ledger changed for one hire
      // (`specialists:event`, also replayed on attach). Lands on the Task
      // card keyed by run.parentToolCallId. A steer ("send a note") rides on
      // `run.notes` — there is no separate note action; the reducer derives
      // the Activity-trail 'note' segments from the run record itself
      // (chat-reducer.ts's SPECIALIST_RUN_CHANGED case).
      type: 'SPECIALIST_RUN_CHANGED';
      sessionId: string;
      run: SpecialistRunView;
    }
  | {
      // Background Bash (G-1): the live shell-run record lands on its Bash card
      // (chat-reducer.ts's SHELL_RUN_CHANGED case). A record for an unknown
      // card is dropped (SPECIALIST_RUN_CHANGED parks one instead).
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
      // One-core R6-2 (instant buttons on a phone), see state/permission-answer.ts. `pending`: the answer is drawn before the computer confirms;
      // `waiting`: its reply was lost; `settled`: confirmed, drop the mark; `undone`: put the card back (`unconfirmed`: say the answer could not be confirmed).
      type: 'PERMISSION_ANSWER';
      sessionId: string;
      requestId: string;
      step: 'pending' | 'waiting' | 'settled' | 'undone';
      unconfirmed?: boolean;
    }
  | {
      // admin-password design §2.5/§2.6: sets ToolCallState.passwordAsk (or
      // the matching nested Task-card segment for a specialist's own sudo) on
      // the Bash card named by `toolUseId` — matched directly, unlike
      // PERMISSION_REQUEST, because the broker/askpass-server already know
      // exactly which running call is asking.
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
      // admin-password design §2.2/§2.6: clears passwordAsk wherever it is
      // set for this requestId — delivered, refused, socket closed, or the
      // session was torn down. Matched by requestId (unique per ask), so no
      // toolUseId is needed to find the right card.
      type: 'PASSWORD_RESOLVED';
      sessionId: string;
      requestId: string;
    }
  | {
      // Remote access batch 2 (§7): the host says this ask was answered on
      // another device (hook:event PermissionResolved). Clears the ask with a
      // neutral note; a no-op unless the card is still awaiting.
      type: 'PERMISSION_RESOLVED_ELSEWHERE';
      sessionId: string;
      requestId: string;
      // A desktop window clears the card without the "answered elsewhere" note — the
      // note would name the wrong device there (T2 re-review, 4).
      silent?: boolean;
    }
  | {
      // Remote access batch 2 (§7): the host finished replaying open asks on a
      // reconnect and lists the ones still open — every awaiting card not in
      // the list was answered while this client was away.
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
      // A slash command read from its command tags (TranscriptEvent.data.slashCommand). It starts
      // no turn: many commands get no reply, and a watching device would stay "thinking".
      slashCommand?: boolean;
      /** Files attached to a Claude Code queue send (TranscriptEvent.data.attachedFiles), drawn as chips. */
      attachedFiles?: string[];
      // Host-injected user-role turn (TranscriptEvent.data.injected, e.g.
      // 'specialist-report') + its structured header. Carried onto the
      // timeline entry so the renderer draws a compact report card, not a bubble.
      injected?: string;
      injectedMeta?: InjectedMeta;
      // Present when this event came from a subagent's JSONL (the briefing
      // Claude Code writes as the subagent's first user-role line). Reducer
      // uses these to drop it from the main chat timeline — the briefing is
      // already shown inside the parent Agent card's Briefing section.
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  | {
      type: 'TRANSCRIPT_ASSISTANT_TEXT';
      sessionId: string;
      uuid: string;
      text: string;
      timestamp: number;
      // Task 2.4: model from the transcript's `message.model` field, captured
      // on the first assistant-text of a turn so the model pill/metadata is
      // visible on in-flight turns (before turn-complete stamps it definitively).
      model?: string;
      // Native runtime: per-token delta id. Same partId → merge into the last
      // text segment (mirrors reasoning). CC omits it → whole-block append.
      partId?: string;
      /** Claude Code's error label on a reply CC wrote itself (card #236). */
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
      // The transcript event's own stamp (epoch ms). REQUIRED so that a producer
      // that forgets it fails the build: the buddy once dropped it and every
      // specialist note fell to the tail of its trail there. The top-level card
      // ignores it; a CHILD tool row (parentAgentToolUseId set) carries it onto its
      // segment so a specialist's mid-run note can be placed among the tool calls by
      // time (chat-reducer.ts reconcileNoteSegments).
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
      // Claude Code: background work a card started has ended (its
      // <task-notification>). Matched to the card by toolUseId, else by task id.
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
      // /skill-name in a native session. Appends the compact invocation card;
      // the instructions themselves never reach the timeline.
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
      // End of a transcript replay. Reaps tool cards the replayed history left
      // 'running' — a transcript stops wherever the process died, so its last
      // tool_use may have no result. Only acts when `sessionIdle` is true; the
      // same replay fires on a live re-dock, where the running tool is real.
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
      // Stamped by SubagentWatcher onto turn-complete events that originate
      // in a sub-agent JSONL. Reducer must drop these so a sub-agent's
      // end_turn doesn't pollute parent state — see chat-reducer.ts.
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  | {
      // One finished specialist's TOTAL spend, folded into the parent session's
      // totals (spec §2). Deliberately NOT a turn event: it must not end a turn,
      // create a timeline entry, or touch the subagent card. The child's own
      // turn-complete is never counted, precisely so this event can be — see the
      // WHY block on TRANSCRIPT_TURN_COMPLETE in chat-reducer.ts.
      type: 'TRANSCRIPT_SUBAGENT_USAGE';
      sessionId: string;
      uuid: string;
      timestamp: number;
      usage: TurnUsage | null;
      parentAgentToolUseId?: string;
      agentId?: string;
    }
  // Dispatched when the transcript watcher detects Claude Code's
  // user-interrupt markers ("[Request interrupted by user]" / "...for tool
  // use"). Task 5 consumes this in the reducer to end the in-flight turn
  // without rendering the marker as a user bubble.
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
      /** Native runtime only: what the abandoned turn had already spent, priced
       *  in main. Folded into session totals (never onto the turn) — see the
       *  reducer case. Absent for a Claude Code interrupt and for a turn that
       *  measured nothing. */
      usage?: TurnUsage;
    }
  // Perf cycle 2 — paged history. HISTORY_LOADED (whole-file replay behind a
  // "See previous messages" button) is retired; a page is fetched automatically
  // when the top of the list scrolls into view.
  | { type: 'HISTORY_PAGE_REQUESTED'; sessionId: string }
  | { type: 'HISTORY_PAGE_FAILED'; sessionId: string }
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
  // Snapshot card shown when user runs /cost or /usage. Point-in-time —
  // doesn't auto-update even as live stats change (see status bar for live view).
  | {
      type: 'SHOW_USAGE_CARD';
      sessionId: string;
      snapshot: UsageSnapshot;
    }
  // The limits an Antigravity card asked for when it opened have arrived: they replace the ones it was drawn with. That one card only.
  | {
      type: 'USAGE_CARD_LIMITS';
      sessionId: string;
      entryId: string;
      limits: Pick<UsageSnapshot, 'fiveHourUtilization' | 'fiveHourResetsAt' | 'sevenDayUtilization' | 'sevenDayResetsAt'>;
    }
  // /clear wipes the visible timeline and inserts a thin divider. Claude Code's
  // own context reset is handled separately by forwarding /clear to the PTY.
  // Reducer uses endTurn() to fail any tools orphaned mid-turn.
  | {
      type: 'CLEAR_TIMELINE';
      sessionId: string;
      /** Stable id so the divider survives re-renders. ABSENT = reset the turn only and draw NO divider: a live native `context-clear` event
       *  (the record's own `session:live` clear draws the line, once, for both runtimes; sync-fix6). */
      markerId?: string;
      timestamp: number;
    }
  // Typed `/model <alias>` in chat: replaces the raw "/model opus" bubble with
  // a thin divider, same shape as /clear's. Dispatched only after the PTY send
  // actually went through (slash-command-dispatcher.ts) — never optimistic
  // about a switch that may have been refused.
  | {
      type: 'MODEL_SWITCH_MARKER';
      sessionId: string;
      markerId: string;
      timestamp: number;
      label: string;           // e.g. "Model switched to Opus"
    }
  // Spinner card shown during /compact. Sets compactionPending flag + inserts
  // a 'compacting' timeline entry so users see *something* is happening.
  | {
      type: 'COMPACTION_PENDING';
      sessionId: string;
      cardId: string;
      timestamp?: number;
      beforeContextTokens: number | null;
      // Native: the IPC call's own answer ends this spinner (marker or refusal),
      // so App's 3-minute "may have failed" watchdog must not guess instead —
      // a slow local summary legitimately runs longer and its marker was lost.
      awaitsResult?: boolean;
      // The computer raised this spinner and ends it itself (main/session-live.ts watchdog): no screen watchdog guesses (one-core R5-4a).
      hostOwned?: boolean;
    }
  // A native summary the user stopped (or a switch popup that gave up): drop the
  // spinner with NO marker — nothing was compacted, and nothing "may have failed".
  | { type: 'COMPACTION_CANCELLED'; sessionId: string; operationId?: string }
  // Compaction finished — remove spinner, clear timeline, add marker with diff.
  // Triggered by transcript-shrink OR first turn-complete (resume-from-summary).
  | {
      type: 'COMPACTION_COMPLETE';
      sessionId: string;
      markerId: string;
      // A durable summary is valid without a local spinner and must not end a
      // newer/live logical turn when a screen restores or receives it late.
      recorded?: boolean;
      /** Exact predecessor from ordered page replay; not persisted or inferred from clocks. */
      predecessorUuid?: string;
      predecessorToolUseId?: string;
      operationId?: string;
      timestamp?: number;
      afterContextTokens: number | null;
      // Native sessions only. The Claude Code path leaves this undefined and the
      // reducer falls back to compactionPending.beforeContextTokens, which is
      // read from CC's statusline — a figure a native session never writes, so
      // before this field a native compaction could only ever say "Conversation
      // compacted" and never how much it freed.
      beforeContextTokens?: number | null;
      aborted?: boolean;       // true when watchdog fires — marker text differs
      summary?: string;        // Full compaction summary, surfaced as expandable section under the marker
      // Native spontaneous compaction (no manual /compact): there is no
      // compactionPending flag to satisfy the stale-event guard, so this bypasses
      // it to insert the marker. CC's paths never set it.
      auto?: boolean;
      /** Claude Code's own record of who started it; 'auto' is named in the divider so it never looks like something the user did. */
      ccTrigger?: 'auto' | 'manual';
      // Native compaction: the kept tail's first user message (see SystemMarker).
      retainedFromUuid?: string | null;
    }
  // A native HISTORY REWRITE that ran outside a turn — /compact or /clear.
  //
  // Separate from COMPACTION_COMPLETE on purpose: that action draws the timeline
  // MARKER (legacy completions require pending/auto; recorded summaries do not), while this one carries
  // the two facts that must land whether or not a marker is drawn — the window's
  // new occupancy, and the summarize request's own bill. Folding them in would
  // make a compaction whose marker guard happened not to fire silently lose both.
  | {
      type: 'NATIVE_HISTORY_REWRITTEN';
      sessionId: string;
      /** The rewrite event's uuid — the totals add below is NOT idempotent, and
       *  a re-dock replay re-delivers the event (same reasoning as
       *  turn-complete's `alreadyCounted` guard). */
      uuid: string;
      /** Tokens occupying the window after the rewrite; null when the harness
       *  had no figure to report. */
      contextUsedTokens: number | null;
      /** The summarize call's OWN usage, already priced in main. Absent on
       *  /clear (no model call) and on a summary whose usage never settled. */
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
// Maps and Sets are not JSON-safe. These helpers flatten a ChatState
// into tuple arrays for transport over IPC / WebSocket, and restore
// the live structure on the other side. Used by remote-access hydration
// so a newly-connected browser can receive the desktop's full chat state
// in a single message.

export interface SerializedSessionChatState {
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
  // Optional so a pre-field snapshot from an older host still deserializes.
  errorCode?: string | null;
  // Optional so a pre-field snapshot from an older host still deserializes.
  errorKind?: string | null;
  // Optional so a pre-field snapshot from an older host still deserializes.
  stallWarning?: { retryInMs: number; willRetry: boolean; reason?: string } | null;
  // Optional so a pre-field snapshot from an older host still deserializes.
  // Serialized (unlike promptProcessing) because a parked turn is a condition
  // of the HOST that outlives any one client — a phone reconnecting to a
  // stalled desktop session must still see the card. Cross-device clock skew
  // makes the elapsed number approximate on remote; that is accepted.
  stalledSince?: number | null;
  lastBufferActivityAt: number;
  compactionPending: { id?: string; startedAt: number; beforeContextTokens: number | null; awaitsResult?: boolean; hostOwned?: boolean } | null;
  // Optional so a pre-field snapshot from an older host still deserializes.
  // Serialized because it is a fact about the SESSION's window, not about one
  // client's view: a phone that reconnects after the desktop compacted must see
  // the same re-based gauge, not the pre-compaction one.
  contextUsedOverride?: number | null;
  modelState?: import('../../shared/engine-types').EngineModelState | null;
  modelInfo?: { modelId: string; sizeBytes: number | null } | null;
  modelLoadedBytes?: number | null;
  modelLoadExpectedMs?: number | null;
  modelEverResident?: boolean;
  // Optional so a pre-field snapshot from an older host still deserializes.
  seenUuids?: string[];
  // Task 12: renderer-local by design (see queuedMessages' WHY comment) — a
  // remote client's own queue state doesn't come through here, but the field
  // is still serialized so a same-origin reload doesn't silently drop rows
  // mid-session. Optional so a pre-field snapshot from an older host still
  // deserializes.
  queuedMessages?: Array<{ queueId: string; content: string; timestamp: number }>;
  // Optional so a pre-field snapshot from an older host still deserializes.
  history?: { cursor: PageCursor | null; hasMore: boolean; loading: boolean };
  // Optional so a pre-field snapshot from an older host still deserializes —
  // it comes back as empty totals, which read as "nothing counted yet" rather
  // than as a crash or a wrong number.
  totals?: SessionTotals;
  // Step 3 (2026-08-17): survives resume — the accounting is a fact about the
  // session's prompt, which IS rebuilt on resume. Optional so a pre-field
  // snapshot from an older host still deserializes.
  sessionContext?: SessionContext | null;
  // Optional so a pre-field snapshot from an older host still deserializes.
  ccBackgroundOutcomes?: Record<string, import('../../shared/types').CcBackgroundRun>;
  backgroundCommands?: import('./background-commands').BackgroundCommands;
  /** Optional: an older computer sends none. */
  latestNotify?: { toolUseId: string; needsAnswer: boolean } | null;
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
        // WHY filtered: the failure card is on-screen only (waiting-notice T4); a copy handed to another screen must not carry it.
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
        stallWarning: s.stallWarning,
        stalledSince: s.stalledSince,
        lastBufferActivityAt: s.lastBufferActivityAt,
        compactionPending: s.compactionPending,
        contextUsedOverride: s.contextUsedOverride,
        modelState: s.modelState,
        modelInfo: s.modelInfo,
        modelLoadedBytes: s.modelLoadedBytes,
        modelLoadExpectedMs: s.modelLoadExpectedMs,
        modelEverResident: s.modelEverResident,
        seenUuids: Array.from(s.seenUuids),
        queuedMessages: s.queuedMessages,
        // `loading` is normalised to false on the way out: an in-flight fetch
        // belongs to the client that started it, and a hydrating client that
        // inherited loading:true would never fetch again.
        history: { ...s.history, loading: false },
        totals: s.totals,
        sessionContext: s.sessionContext,
        ccBackgroundOutcomes: s.ccBackgroundOutcomes,
        backgroundCommands: s.backgroundCommands,
        latestNotify: s.latestNotify ?? null,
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
      // WHY: remote hydration must not revive a request that may already have ended.
      inProgressUsage: null,
      usageProgressAt: 0,
      usageProgressUuid: null,
      currentGroupId: ser.currentGroupId,
      currentTurnId: ser.currentTurnId,
      lastActivityAt: ser.lastActivityAt,
      activeTurnToolIds: new Set(ser.activeTurnToolIds),
      attentionState: ser.attentionState,
      // Older remote hosts predate errorMessage — default null so a
      // pre-field snapshot hydrates without an undefined leaking into state.
      errorMessage: ser.errorMessage ?? null,
      // WHY carried: a phone that reconnects must get the same action button.
      errorCode: ser.errorCode ?? null,
      errorKind: ser.errorKind ?? null,
      // Older hosts predate stallWarning — default null so a pre-field snapshot hydrates.
      stallWarning: ser.stallWarning ?? null,
      // Older hosts predate stalledSince — default null so a pre-field snapshot hydrates.
      stalledSince: ser.stalledSince ?? null,
      // Older hosts predate browserAsk — absent means no card (card #205).
      browserAsk: ser.browserAsk ?? null,
      // Older hosts predate mediaAsk — absent means no card (card #267).
      mediaAsk: ser.mediaAsk ?? null,
      // Deliberately NOT serialized: prefill is an in-flight condition of THIS
      // client's stream. A hydrating client (remote reconnect, window restore) is
      // not mid-prefill, and restoring a stale "Reading your prompt…" would be a
      // lie that never clears — nothing would arrive to reset it.
      promptProcessing: null,
      // Transient like promptProcessing — a hydrating client is not mid-stream.
      lastOutputAt: null,
      lastBufferActivityAt: ser.lastBufferActivityAt,
      compactionPending: ser.compactionPending,
      contextUsedOverride: ser.contextUsedOverride ?? null,
      // Older hosts predate these — default null so a pre-field snapshot hydrates.
      modelState: ser.modelState ?? null,
      modelInfo: ser.modelInfo ?? null,
      modelLoadedBytes: ser.modelLoadedBytes ?? null,
      modelLoadExpectedMs: ser.modelLoadExpectedMs ?? null,
      modelEverResident: ser.modelEverResident ?? false,
      // Older hosts predate seenUuids — default to an empty Set (not undefined,
      // which would crash the reducer's .has() dedup check).
      seenUuids: new Set(ser.seenUuids ?? []),
      // Older hosts predate queuedMessages — default to an empty list.
      queuedMessages: ser.queuedMessages ?? [],
      modelAnnounced: null, // live-session only (R5-4a), never in a snapshot
      // Older hosts predate paged history — default to "nothing older known",
      // which is what a hydrated snapshot already represents.
      history: ser.history
        ? { cursor: ser.history.cursor ?? null, hasMore: !!ser.history.hasMore, loading: false }
        : { cursor: null, hasMore: false, loading: false },
      // Older hosts (and a pre-field snapshot) predate totals — default to
      // empty totals rather than undefined.
      totals: ser.totals ?? emptyTotals(),
      // Older hosts predate sessionContext — default null (no panel/banner).
      sessionContext: ser.sessionContext ?? null,
      // Older hosts predate background tracking — nothing seen yet.
      ccBackgroundOutcomes: ser.ccBackgroundOutcomes ?? {},
      // Older hosts predate the command list — start empty.
      backgroundCommands: ser.backgroundCommands ?? {},
      latestNotify: ser.latestNotify ?? null,
      ...(ser.peerDeliveries ? { peerDeliveries: ser.peerDeliveries } : {}),
      ...(ser.workflowRuns ? { workflowRuns: ser.workflowRuns } : {}),
      ...(ser.runningWork ? { runningWork: ser.runningWork } : {}),
    });
  }
  return result;
}

/** Structured header for a host-injected specialist report — mirrors TranscriptEvent.data.injectedMeta. */
// WHY a re-export: InjectedMeta used to be derived from TranscriptEvent['data'] (a
// self-reference that cannot survive `data` becoming a union, M5). The real type
// lives in shared/types.ts; renderer files keep importing it from here.
export type { InjectedMeta };
