import type { CatalogMeta } from './catalog-types';
import type { ProjectInstructionSummary } from './project-instruction-summary';
import type { TranscriptEvent } from './transcript-event-types';
// Re-export so importers keep using '../shared/types' for the transcript event types.
export * from './transcript-event-types';

// 'auto' is Claude Code's classifier-backed mode, between 'auto-accept' and 'bypass'. Plan-gated: only in the
// Shift+Tab cycle on Opus 4.7 1M.
export type PermissionMode = 'normal' | 'auto-accept' | 'plan' | 'auto' | 'bypass';

// Which PermissionRequest categories are auto-approved in bypass mode: only the few it still fires (protected path
// writes, compound cd, …).
export interface PermissionOverrides {
  approveAll: boolean;            // Blanket approve everything (except AskUserQuestion)
  protectedConfigFiles: boolean;  // .bashrc, .gitconfig, .mcp.json, etc.
  protectedDirectories: boolean;  // .git/, .claude/ (non-exempt paths)
  compoundCdRedirect: boolean;    // cd + output redirection (path resolution bypass)
  compoundCdGit: boolean;         // cd + git (bare repository attack protection)
}

export const PERMISSION_OVERRIDES_DEFAULT: PermissionOverrides = {
  approveAll: false,
  protectedConfigFiles: false,
  protectedDirectories: false,
  compoundCdRedirect: false,
  compoundCdGit: false,
};

// Which runtime backs a session (default 'claude').
// 'claude' = Claude Code CLI over PTY; 'native' = YouCoded's own harness; 'shell' = a plain terminal with no AI, made
// only by "Run in terminal" (engine:run-in-terminal), so renderer branches can see it.
export type SessionProvider = 'claude' | 'native' | 'shell' | 'antigravity';

// A model reference portable ACROSS devices, stored on Conversation Store records. Not the device-local providerId,
// which only resolves in this device's providers.json and would break resume on synced devices. Here because
// PastSession needs it and shared/ must never import from main/.
export interface PortableModelRef {
  modelId: string;
  providerType: string;
  providerLabel: string;
}

// Ack for native:send: 'sent' = dispatched, 'queued' = behind the running turn, 'failed' = refused (reason says why).
// 'queued' carries the host's queueId so the renderer can target it with native:queue-remove.
/** Why a native Bash ask was forced below every stored rule (no saved grant can skip it, no "Always allow"). The
 *  card's wording comes from this, so it never claims more than the check knows:
 *  - 'removal' (workspace, home, disk root or system folder; rm-target.ts), 'removal-if-empty' (only if a path
 *    variable is empty), 'removal-unknown' (folder is command output or an unfollowable cd);
 *  - 'secret-path' (reads a credential file; bash-secret-paths.ts), 'secret-maybe' (could, via a glob or find);
 *  - 'protected-config' / '-check' (changes, or cannot be shown only to read, what controls the assistant);
 *  - 'runs-unread' (runs text nobody can read first, e.g. a download). */
export type FloorStop = 'removal' | 'removal-if-empty' | 'removal-unknown' | 'secret-path' | 'secret-maybe' | 'admin' | 'protected-config' | 'protected-config-check' | 'runs-unread';

/** A running Bash call whose `sudo` waits for the computer password. The password never enters this state, a
 *  transcript or the model's view. */
export interface PasswordAsk {
  requestId: string;
  /** The exact admin step, read from the sudo process itself, never the command's own prompt text. */
  command: string;
  /** The command the admin step is inside (an install script), so the card can say who asks. */
  via?: string;
  /** Set after a wrong password: how many tries sudo has left. */
  triesLeft?: number;
}

export type NativeSendResult =
  | { status: 'sent' }
  | { status: 'queued'; queueId: string; /** watching only: the running device had already taken this message */ duplicate?: true }
  // initializing refuses admission and keeps the draft; not-live means the conversation ended. 'starting' comes from
  // older hosts.
  | { status: 'failed'; reason: 'not-live' | 'queue-full' | 'starting' | 'initializing' | 'changed' | 'compacting' | 'stopped' | 'not-reachable' | 'too-big' | 'not-allowed' | 'send-id-reused' | 'update-needed' }
  // Antigravity is running and turned the message down; nothing is known about why, so nothing is claimed.
  | { status: 'failed'; reason: 'refused' }
  // A card in an Antigravity chat waits for an answer; it takes no message until then. Known, so the notice says it.
  | { status: 'failed'; reason: 'card-waiting' }
  // Its own reason: "couldn't take your message" beside the sign-in card would hide what to do.
  | { status: 'failed'; reason: 'signed-out' }
  // Antigravity checks pictures before sending; `file` names the bad one ('' = all together). Nothing was sent.
  | { status: 'failed'; reason: 'picture-too-large' | 'picture-unreadable' | 'pictures-too-large'; file: string }
  // The chat is being moved to another device right now: nothing was sent and the words stay. `to` is that device's name when known ("Moving this chat to Desktop").
  | { status: 'failed'; reason: 'moving'; to?: string };

/** `native:switch-model`. 'needs-summary' changes nothing yet (the chat is too long for the model); every failure
 *  keeps the current model. */
export type NativeSwitchFailure =
  | 'not-live' | 'turn-in-flight' | 'nothing-to-compact' | 'summary-failed'
  | 'interrupted' | 'cannot-fit' | 'too-small' | 'error';
/** `native:set-context-size`: same shape as a model switch. 'not-adjustable': this model's size is not chosen here. */
export type NativeContextSizeResult =
  | { status: 'changed'; summarized?: true }
  | { status: 'needs-summary' }
  | { status: 'failed'; reason: NativeSwitchFailure | 'not-adjustable'; detail?: string };
/** `native:set-effort`. */
export type NativeEffortResult =
  | { status: 'changed' }
  | { status: 'failed'; reason: 'not-live' | 'error'; detail?: string };
export type NativeSwitchResult =
  // `summarized`: a summary committed first, so its marker ends the chat's card.
  | { status: 'switched'; summarized?: true }
  | { status: 'needs-summary' }
  | { status: 'failed'; reason: NativeSwitchFailure; detail?: string };

export interface SessionInfo {
  id: string;
  name: string;
  cwd: string;
  permissionMode: PermissionMode;
  skipPermissions: boolean;
  status: 'active' | 'idle' | 'destroyed';
  createdAt: number;
  /** Epoch ms of the last message. From the saved conversation, so "Idle · 10m" survives a restart and matches on
   *  every screen. Absent = unknown. */
  lastMessageAt?: number;
  /** Which runtime backend this session runs — 'claude' (default), 'native' or 'shell' */
  provider: SessionProvider;
  /** The chat's real project folder when this session runs without it (the project is on another device). `cwd` is then the app's empty placeholder folder, so screens name THIS folder and add "(Not Available)". Absent otherwise. */
  /** provider='shell' only: the spawned shell ('fish', 'zsh', …), used as the session's label. */
  shellName?: string;
  /** Native only: the RESOLVED preset id ('assistant' | 'coder' or one of the person's own; a stored 'chat' resolves to 'assistant'). */
  harnessId?: string;
  /** Native only, for one of the person's own assistants: its name, for the labels. */
  harnessName?: string;
  /** Model alias the session was started with (e.g. 'claude-sonnet-4-6') */
  model?: string;
  /** The saved conversation this session resumed, so a pending handoff tab recognises its own creation push. */
  resumeSessionId?: string;
  /** Native only: the bound provider KIND. WHY not looked up by model id: two providers can offer the same id (an
   *  API key and the ChatGPT plan), which would show plan usage for API spend. Absent: the renderer reports nothing
   *  when the id is ambiguous. */
  providerType?: string;
  /** The page this chat is the assistant for. A window adds such a chat to its list but
   *  never switches to it: it opened in the page's own chat. */
  pageId?: string;
  /** Text to prefill into the input bar, consumed once by InputBar. */
  initialInput?: string;
  /** Claude Code session still on its startup dialogs (no hook yet): a window connecting mid-startup must not open
   *  the chat box onto a live dialog. Absent = started. */
  awaitingStart?: boolean;
  /** A watch tab opened because a chat moved away from THIS window: the id of the old tab it replaces. Named by the main process at creation, the only thing that ties the two tabs (and their message-box words) together (renderer/state/chat-draft.ts). */
  replacesTab?: string;
  /** A view tab put back at launch: it goes to this place among the tabs and does not take the screen from the chat already on it. */
  /** A chat put back at launch: its place in the list of open chats (views carry it in `restored`). */
  launchPlace?: number;
  restored?: { place: number };
  /** A watch tab: the Mesh's id for the chat it shows (`runtime:id`), when known. Lets a draft kept from a closed leftover tab of the same chat be claimed by this tab. */
  chatId?: string;
  /** The chat's own id, when it runs under another one (a chat that moved back). */
  draftChat?: string;
  /** The chat's real project when this session runs without it, chat only (its folder here is an empty stand-in). */
  projectNotHere?: string;
}

// A refused resume creates no session; distinct from startup errors and offline (which may still make one).
export type SessionCreateResult = (SessionInfo & { reused?: true; /** Another window shows this chat. */ elsewhere?: true }) | { status: 'lease-denied'; device?: string };

// Only admitted attempts carry a real session; saved-copy is consent, not confirmation.
export type HandoffAttemptResult =
  | { id: string; status: 'waiting' | 'incomplete' | 'cancelled' | 'failed'; cause?: string;
      holder?: { deviceId: string; device: string } }
  | { id: string; status: 'admitted'; source: 'confirmed' | 'saved-copy'; session: SessionInfo };
export type HandoffCreateParams = { name: string; cwd: string; skipPermissions: boolean; resumeSessionId: string; provider: 'claude' | 'native'; model?: string; binding?: { providerId: string; modelId: string }; cols?: number; rows?: number; preset?: string; /** The person set the Skip permissions switch for this resume. */ skipPermissionsChosen?: boolean };

export interface HookEvent {
  type: string;
  sessionId: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

// --- Transcript watcher types ---

export type TranscriptEventType =
  | 'user-message'
  | 'assistant-text'
  | 'tool-use'
  | 'tool-result'
  // `thinking` blocks carry no chat text; sent as heartbeats so silence is not read as 'stuck'.
  | 'assistant-thinking'
  | 'turn-complete'
  // {type:"user", isCompactSummary:true}: compaction finished (/compact appends, so file size can't tell).
  | 'compact-summary'
  // Claude Code's user-interrupt marker (ESC): ends the turn without a user bubble.
  | 'user-interrupt'
  // Appended by TRANSCRIPT_REPLAY after the last historical event (never parsed, never persisted), so the reducer
  // can reap tool calls with no result. `data.sessionIdle` = main can affirm nothing is in flight (a window
  // re-docking a live turn must not fail its running tool).
  | 'replay-complete'
  // Native only: a provider/stream failure ended the turn (data.text). Persisted so a reopened chat shows the note.
  | 'session-error'
  // Native only: /clear's context barrier. The log is append-only, so a marker is appended and everything before it
  // is ignored on rebuild. Persisted, or resume would resurrect dropped context.
  | 'context-clear'
  // Both runtimes: the "Model switched to …" divider.
  | 'model-switch'
  | 'chat-moved'
  // Native only: /skill-name. Persisted because the instructions are part of model history (`data.body`); the UI
  // shows only id/name/args as a card, and `skillPath` opens the file.
  | 'skill-invoked'
  // Native only: a finished specialist's TOTAL spend, reported to the PARENT for its status bar; persisted on it.
  // Not a forwarded turn-complete, which would end the PARENT's turn and give it the child's model. Never enters
  // the timeline or model history.
  | 'subagent-usage'
  // Claude Code only: a background task ended (<task-notification>), the ONLY signal it is over.
  | 'background-task'
  // Claude Code only: what became of a cross-session message (peer-delivery.ts).
  | 'peer-delivery';

/** A background task's end state per its <task-notification>; 'killed' is folded into 'stopped'. */
type CcBackgroundStatus = 'running' | 'completed' | 'failed' | 'stopped' | /** Antigravity's sub-agents only: over, and nobody said how. Neither finished nor stopped nor failed. */ 'ended';

/** See ToolCallState.ccBackground. `result` = a helper's report; `summary` = how it ended. */
export interface CcBackgroundRun {
  taskId: string;
  status: CcBackgroundStatus;
  summary?: string;
  result?: string;
  /** Antigravity only: what is known of a sub-agent nobody called finished ('unheard' = no reports at all here). */
  ending?: 'not-run' | 'partly-run' | 'no-report' | 'unheard';
  /** A Bash command's exit code (read from the notice's summary text). */
  exitCode?: number;
  /** When the end was read (epoch ms) — the background-command list shows it. */
  endedAt?: number;
  /** A helper that ended its turn while something it started still runs; it picks up again by itself (shared/running-work.ts). */
  waiting?: boolean;
  /** Only on the `reopen:<taskId>` marker in `ccBackgroundOutcomes`: the SendMessage
   *  call that resumed this finished helper. See cc-background.ts `markHelperReopened`. */
  viaToolUseId?: string;
}

/**
 * "The page before this one": `offset` is the byte where its page STARTS (built-in chats with helpers carry an array
 * index instead, and `path` says which; the renderer never looks). `sizeAtRead` notices a /clear or /compact rewrite.
 */
/** Payload for the TRANSCRIPT_PAGE request. `beforeCursor: null` = newest page. */
export interface TranscriptPageRequest {
  sessionId: string;
  beforeCursor: PageCursor | null;
  /**
  /** Fallback locator when the watcher doesn't know the session yet (resume before CC's hook reports the path): the
   *  handler resolves ~/.claude/projects/<slug>/<claudeSessionId>.jsonl itself. */
  claudeSessionId?: string;
  projectSlug?: string;
  /** First page only: read to EOF, not the tailer's start, or a rebuilt renderer loses recent messages. */
  toEnd?: boolean;
}

export interface PageCursor {
  path: string;
  offset: number;
  sizeAtRead: number;
}

/** One page of conversation history, oldest -> newest within the page. */
export interface TranscriptPageResult {
  events: TranscriptEvent[];
  /** Handle for the next older page. */ cursor: PageCursor | null;
  hasMore: boolean;
  /** Native page is idle. */ reconcileInterrupted?: boolean;
  /** CC tool calls before the pre-spawn cutoff; new calls on this page stay live. */ reconcileInterruptedToolIds?: string[];
  /** No Claude Code process is attached to this transcript (only being viewed), so unended background work reads
   *  stopped instead of spinning. */
  reconcileBackground?: boolean;
  /**
   * The transcript could not be located, as distinct from the start of the conversation (also an empty page with
   * hasMore:false, which is final). RETRY on this, never record it.
   */
  unresolved?: true;
}

// --- Chat view types ---

type ToolCallStatus = 'running' | 'complete' | 'failed' | 'awaiting-approval';

// jsdiff-style hunk from Claude Code's `toolUseResult.structuredPatch`; preferred over rebuilding from
// old_string/new_string because line numbers are real file positions.
export interface StructuredPatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Each string begins with ' ' (context), '-' (deletion), or '+' (addition). */
  lines: string[];
  /** The change was too large to compare (harness/tools/edit.ts, agy/changed-lines.ts). `lines` is empty, so nothing is counted or drawn from it. */
  tooLarge?: true;
}

/**
/**
 * One entry in a subagent's nested timeline (AgentView). A native specialist's segment can be 'awaiting-approval' and
 * carry the ask fields, rendered inside the launching Task card; CC subagents never take that status.
 */
export type SubagentSegment =
  | {
      type: 'text';
      id: string;
      content: string;
      // Native per-token delta id, so deltas coalesce into one segment. CC events never set it.
      partId?: string;
      /** Epoch ms; only used to place a mid-run 'note' among the rows on replay (reconcileNoteSegments). */
      timestamp?: number;
    }
  | {
      type: 'tool';
      id: string;
      toolUseId: string;
      toolName: string;
      input: Record<string, unknown>;
      status: 'running' | 'complete' | 'failed' | 'awaiting-approval';
      /** As on 'text'. */
      timestamp?: number;
      response?: string;
      error?: string;
      structuredPatch?: StructuredPatchHunk[];
      /** While 'awaiting-approval': the request the nested buttons answer. */
      requestId?: string;
      denyListed?: boolean;
      external?: boolean;
      floorStop?: FloorStop;
      /** Claude Code asks: a danger the card shows. Never decides anything (main/ask-risk.ts). */
      risk?: FloorStop;
      checkNote?: string;
      permissionMode?: 'ask' | 'auto-edit' | 'plan' | 'full-auto';
      chainsHonoured?: boolean;
      /** Who asks, as the ask itself said (a card can hold several helpers, and only our own engine's carries a run record). */
      askedBy?: { childId: string; agentType: string; title: string };
      /** A request id a resolution cleared, kept so a later expiry still finds this row. */
      resolvedRequestId?: string;
      /** This nested Bash call's sudo waits for the password (nests under its Task card). */
      passwordAsk?: PasswordAsk;
    }
  | {
      /** A steer from the user or the parent model, shown so the user sees what the helper was told. */
      type: 'note';
      id: string;
      content: string;
      from: 'user' | 'assistant';
      timestamp: number;
    }
  | {
      /** The specialist's reasoning, a collapsed "Thinking" row inside the card only. */
      type: 'thinking';
      id: string;
      content: string;
      partId?: string;
      /** As on 'text'. */
      timestamp?: number;
    };

/** A mid-run steering message, kept on the ledger record so a card replay shows the same history. */
export interface SpecialistNote {
  text: string;
  from: 'user' | 'assistant';
  at: number;
}

/**
 * What the renderer knows about one specialist hire, keyed by its Task call (mirrors DelegationRecord). Pushed on
 * `specialists:event` per ledger write and replayed on attach, so status never depends on model prose.
 */
export interface SpecialistRunView {
  childId: string;
  parentToolCallId: string;
  /** Definition id (explorer / worker / a custom file's id). */
  agentType: string;
  /** "Nadia the Rambling Researcher" — minted at spawn. */
  title: string;
  description?: string;
  background: boolean;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | /** Antigravity only (useSpecialists.ts ccRunFromCard): over, how is not known. */ 'ended';
  startedAt: number;
  endedAt?: number;
  steps?: number;
  /** No activity past the idle/in-tool threshold. */
  stale?: boolean;
  /** Which model actually ran it, once resolved (tier fallback stated honestly). */
  model?: { label: string; via?: 'budget' | 'frontier' | 'named' | 'parent'; fallback?: boolean };
  /** Mid-run steers sent to this hire, in order. Absent on a pre-1c record —
   *  the ledger reads that as []. */
  notes?: SpecialistNote[];
  /** Monotonic stamp so a stale push can't flip a finished card back to "running". Set by `toRunView`, not persisted;
   *  missing on either side = "cannot order", accept. */
  seq?: number;
  /** 1 = original hire, +1 per resume (absent = 1). The record describes the NEWEST run only. */
  runNumber?: number;
  /** The Task call whose card carries the newest run (the resume call's id after a resume): live activity and asks
   *  are stamped with it. `parentToolCallId` stays the ORIGINAL hire card (record identity). */
  activeToolCallId?: string;
  /** When the newest run began, if it is a resume (runNumber >= 2). */
  resumedAt?: number;
  /** The original card's report is from an earlier run: say so. False again once a background resume's new report is
   *  folded back; stays true for a foreground resume. */
  reportStale?: boolean;
  /** Finished in the background but its report has not reached the assistant: 'waiting-for-turn', or
   *  'held-after-stop' (until the user writes again). Absent once delivered. */
  reportPending?: 'waiting-for-turn' | 'held-after-stop';
}

/** `specialists:event`: one ledger write. `kind` has one member so a later kind won't change listeners; notes ride on
 *  the run record. */
export type SpecialistsEvent = { kind: 'run'; sessionId: string; run: SpecialistRunView };

/** A background specialist's delivered report, folded into its Task card. */
interface SpecialistReportView {
  text: string;
  status: 'completed' | 'failed';
  steps?: number;
  timestamp: number;
}

/**
/**
 * One roster row (Settings → Specialists, the Task card's consent block). CHARTER and TOOLS are what the child will
 * actually get, never what a source file claimed (safety).
 */
export interface SpecialistDefinitionView {
  id: string;
  displayName: string;
  description: string;
  charter: 'read-only' | 'read-write';
  allowedTools: string[];
  modelPreference?: 'parent' | 'budget' | 'frontier';
  // A project's .claude/agents/ file is also 'claude-code'; only `path` tells it from the user's.
  source: 'builtin' | 'personal' | 'claude-code';
  /** How wide "Always allow" may be: 'user' travels across projects, 'project' is pinned to one. The card only
   *  labels it; main decides the width (tools/task.ts). */
  grantScope: 'builtin' | 'user' | 'project';
  /** Absolute path of the defining file (absent for built-ins). */
  path?: string;
  /** Unmappable tool grants stripped and other narrowing. Empty = loaded verbatim. */
  warnings: string[];
  /** False past MAX_OFFERED_SPECIALISTS: listed in Settings but not given to the Task tool. */
  offered: boolean;
  /** Unclamped; `description` is clamped for the Task tool. */
  fullDescription?: string;
}

/** `specialists:list`: every definition, what the loader could not place (parse failure, id collision) and the folder
 *  paths. Mirrors CatalogSnapshot field-for-field. */
export interface SpecialistsListResult {
  definitions: SpecialistDefinitionView[];
  skipped: { path: string; source: 'personal' | 'claude-code'; error: string }[];
  folders: { personal: string; claudeUser: string; project?: string };
}

/** What the Specialists editor in Settings holds. Two access levels only: main turns them into tool lists. */
export interface SpecialistDraft {
  name: string;
  description: string;
  instructions: string;
  access: 'read-only' | 'can-edit';
  model: 'budget' | 'frontier' | 'parent';
}

/** `specialists:save`: `id` edits that file of yours; without it a new one is created (`copyOf` a built-in keeps
 *  its tools while the access level is unchanged). */
export type SpecialistSaveRequest = SpecialistDraft & { cwd?: string; id?: string; copyOf?: string };

export type SpecialistSaveResult =
  | { ok: true; id: string }
  | { ok: false; error: string; field?: 'name' | 'description' | 'instructions' };

export type SpecialistReadResult = { ok: true; draft: SpecialistDraft } | { ok: false; error: string };

/** The specialist model overrides; `null` = the reviewed provider-matched automatic model, never the parent's. */
export interface DelegatedModelsView {
  budget: { providerId: string; modelId: string; label: string } | null;
  frontier: { providerId: string; modelId: string; label: string } | null;
}

export interface ToolCallState {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  status: ToolCallStatus;
  requestId?: string;
  permissionSuggestions?: string[];
  /** Native broker only: winning rule came from the destructive deny-list →
   *  the "Always allow" button shows a consequence-gated confirm. */
  denyListed?: boolean;
  /** A Claude Code ask whose hook socket died while its menu may still be up. The card STAYS awaiting-approval so the
   *  dot and send gates hold; requestId is cleared. Settled by the tool result, the menu leaving, or Dismiss. */
  expired?: true;
  /** Forced by a path outside the session folder: "Always allow" hidden, since stored rules are never consulted
   *  there. */
  external?: boolean;
  /** Forced by a floor below every rule: "Always allow" hidden; the Full auto stop band names it. */
  floorStop?: FloorStop;
  /** Claude Code asks: a danger the card shows. Never decides anything (main/ask-risk.ts). */
  risk?: FloorStop;
  /** Why Full auto's automatic check asked; the stop card shows it. */
  checkNote?: string;
  /** This command's sudo waits for the password: `status` is 'awaiting-approval' meanwhile. No top-level
   *  `requestId`, so gates must use `needsUserAnswer()` (specialist-cards.ts), not `!!requestId`. */
  passwordAsk?: PasswordAsk;
  /** Native only: permission mode when the ask fired. 'full-auto' + denyListed shows the safety-stop footer. */
  permissionMode?: 'ask' | 'auto-edit' | 'plan' | 'full-auto';
  chainsHonoured?: boolean;
  /** A native hire ask only: the model each unset tier would get for this chat's provider. */
  automaticModels?: { budget?: string; frontier?: string };
  /** A native hire ask only: tools this chat's assistant has switched off. */
  blockedTools?: string[];
  /** On a TOP-LEVEL card only when a child's ask could not be nested, to label who asked. */
  specialist?: { childId: string; agentType: string; title: string };
  /**
   * Native only: the model is still GENERATING this call's arguments (`input` empty, nothing executed). A flag on
   * 'running', not a new status, so status consumers are untouched (only ToolCard's body and reaping opt in).
   * Never persisted: a preparing entry is deleted at turn end, so call/result pairing is unaffected.
   */
  preparing?: boolean;
  /** Argument characters generated so far (liveness counter). */
  preparingChars?: number;
  /** Answered on another device unseen here: the card returns to 'running' with a neutral note. */
  answeredElsewhere?: boolean;
  /** Destin, watching deck W-12: which of the person's OTHER devices answered this card's request, and whether it allowed it. Every screen that hears it;
   *  ToolCard says "Allowed from Phone" / "Denied from Phone" as one line inside the OPENED card, never as a separate notice. */
  answeredFrom?: { device: string; allowed: boolean };
  /** The ask this screen itself answered, so the closing event can still be put on its card. */
  answeredRequestId?: string;
  /** The id resolved elsewhere, kept so a later expiry (Resolved then Expired) or this device's own late answer
   *  still finds the card. */
  resolvedRequestId?: string;
  /** A phone drew its answer before the computer confirmed it; keeps the id to restore it on refusal and to ignore a
   *  re-announce. `inFlight` = no reply yet. */
  answerPending?: { requestId: string; inFlight: boolean };
  /** Restored after an answer got no reply: says so and stays answerable. */
  answerUnconfirmed?: boolean;
  /** Epoch ms of the call (moved to the Yes when one was needed) and of its result. */
  startedAt?: number;
  endedAt?: number;
  response?: string;
  error?: string;
  /** Set when the tool result carries a structuredPatch (Edit/MultiEdit). */
  structuredPatch?: StructuredPatchHunk[];
  // Agent tools only: streamed subagent segments, agentType, and agentId (= agent-<agentId>.jsonl).
  subagentSegments?: SubagentSegment[];
  agentType?: string;
  agentId?: string;
  /**
   * Claude Code only: work that outlives this call (Agent, or Bash `run_in_background`). The tool result is only the
   * launch receipt; this is the real state until the 'background-task' notice.
   */
  ccBackground?: CcBackgroundRun;
  /**
   * Native: the live run of the hire THIS Task call started. Drives card status (a background hire's result is only
   * the launch receipt). Absent on CC cards.
   */
  specialistRun?: SpecialistRunView;
  /** Native: a BACKGROUND hire's report folded back into the launching card; the model still reads it as its next turn. */
  specialistReport?: SpecialistReportView;
  /** Native: the live record of a background Bash command (started so, or moved at its time limit); drives the card. */
  shellRun?: ShellRunView;
}

// ── What the assistant was given ──
// The session-start accounting behind the line above each conversation and its panel. Here because main BUILDS it
// (NativeSessionHost.buildSessionContext).
// NO FILE BODIES: skills alone are hundreds of KB, and this is pushed for every session, held in renderer state and
// re-sent to phones. The panel asks for one file's text when its row is opened.

/** One skill this session may reach. Thin: what `SkillCatalog.list()` already knows; path and size need a read, so
 *  they arrive when the row is opened. */
export interface SessionContextSkill {
  id: string;
  /** The name a person recognises — the last segment of the id. */
  label: string;
  /** The one-liner the model itself is given. */
  description?: string;
  /** 'project' = this project's `.claude/skills`, 'global' = every project (absent: show under Global). */
  scope?: 'global' | 'project';
}

/** One command, rules-folder file or helper this chat can use (card #255). */
export interface SessionContextFile {
  name: string;
  path: string;
  scope: 'global' | 'project';
  description?: string;
  /** A rules file that applies only to matching files: the patterns, in one line. */
  when?: string;
}

export interface SessionContext {
  /** Who assembled the instructions; never present one engine's as another's.
   *  'youcoded': the native harness built it, so every field records what it did.
   *  'claude-code' / 'antigravity': that CLI assembles its own; only the files and skills it can reach are named. Its
   *  prompt, tools and any shortening are absent, not guessed.
   *  Absent = 'youcoded'. */
  assembledBy?: 'youcoded' | 'claude-code' | 'antigravity';
  /** The model this session is bound to, e.g. "qwen2.5-coder:14b". */
  modelLabel?: string | null;
  /** The model's context window in tokens, when known. */
  contextWindowTokens?: number | null;
  /** How the chat's size is decided. `chosen`: user picks 250k/500k/1M (`mode`), `capped` = the model holds less.
   *  `local`: set in Local models. `fixed`: the model's own. Absent on Claude Code. */
  contextSize?: { kind: 'chosen'; mode: import('./context-preferences').ContextMode; capped: boolean } | { kind: 'local' } | { kind: 'fixed' } | null;
  /** Built-in chat's effort: supported levels, whether thinking can be off, and the choice sent. */
  effort?: import('./reasoning-types').EffortChoices | null;
  /** One of the person's own assistants: its name, so the chat says which one it is. */
  assistantName?: string;
  /** Summary line for the top of the panel. */
  summary?: string | null;
  /** The system prompt split into the parts the host assembled it from, for transparency. */
  systemPromptSections?: Array<{ id: string; label: string; text: string }> | null;
  /** The whole prompt, shown when a host cannot split it. */
  systemPrompt?: string | null;
  /** Legacy single-file summary (also present on Claude Code records). */
  projectInstructions?: {
    path: string;
    /** True when the file was outlined to fit the window. */
    truncated: boolean;
    /** Human line when truncated — "3 of 12 sections shown as headings". */
    note?: string | null;
  } | null;
  projectInstructionFiles?: ProjectInstructionSummary[]; // Captured chain; bodies on demand.
  /** `~/.claude/CLAUDE.md`, the every-project file, as it was when the chat started. */
  userInstructions?: {
    path: string;
    truncated: boolean;
    note?: string | null;
    /** There, but it could not be read, so the assistant did not get it. */
    unreadable?: boolean;
  } | null;
  /** Several every-project files: Antigravity's (its folder's and each plugin's rules), or the one file and
   *  what it `@`-imports. */
  globalInstructionFiles?: Array<ProjectInstructionSummary & { plugin?: string }>;
  /** Where the every-project file lives, set by engines that read it: the pop-up offers to create it there. */
  userInstructionsPath?: string;
  /** Commands, rules-folder files and helpers read from `.claude` folders (never an engine's built-ins). */
  commandFiles?: SessionContextFile[];
  ruleFiles?: SessionContextFile[];
  helperFiles?: SessionContextFile[];
  skills?: SessionContextSkill[] | null;
  /** Whether the model was told its skills exist (false below the catalog threshold; /name still works). */
  skillsOffered?: boolean;
  /** YouCoded's engine only: this model takes no tools, so the chat says it can only talk. */
  noTools?: true;
  /** YouCoded's engine only: part of this chat could not be written to disk; the system's words for why. */
  notSaved?: string;
  /** Tools available to the assistant this session. */
  tools?: string[] | null;
  /** MCP servers dropped at session start to fit the tools budget. */
  droppedMcpServers?: string[] | null;

  // ── Antigravity only (assembledBy 'antigravity'). All optional: older records and the other engines never carry them. ──
  /** What the engine itself reported: effort, mode, plan name and its own version, each in its own words. */
  engineFacts?: { effort?: string; mode?: string; plan?: string; version?: string };
  /** Offered commands no scanned folder explains. No claim of origin. */
  offeredCommands?: Array<{ name: string; description?: string }>;
  /** Tool servers this chat started with (`youcoded` = the app's own). Only the server is named. */
  toolServers?: Array<{ name: string; source: 'youcoded' | 'settings' | 'plugin'; plugin?: string; enabled: boolean }>;
  /** From the engine's own list command. Absent = could not be had (not "no plugins"). */
  plugins?: Array<{ name: string; enabled: boolean; skills: string[]; rules: string[]; mcpServers: string[]; hooks: string[] }>;
  /** Hooks may add to what the model sees. */
  hookFiles?: Array<{ path: string; scope: 'global' | 'project'; hooks: Array<{ name: string; enabled: boolean; events: string[] }> }>;
}

/** One file's text, fetched when the user opens its row in the panel.
 *  `text` is what the model receives; `full` is the file on disk. Equal when
 *  nothing was cut. */
export interface SessionContextText {
  path: string;
  text: string;
  full: string;
  truncated: boolean;
}

/** Why a background command is no longer running — the card names it. */
export type ShellStopReason = 'user' | 'assistant' | 'conversation-closed' | 'app-quit';

export interface ShellRunView {
  /** The Bash tool call this run belongs to (the card it renders on). */
  toolUseId: string;
  /** Short id the model uses with BashOutput/KillShell. */
  shellId: string;
  status: 'running' | 'exited' | 'stopped';
  /** Set once the process ended on its own. */
  exitCode?: number;
  /** Set when status is 'stopped'. */
  stopReason?: ShellStopReason;
  /** Moved to the background at its time limit rather than started there. */
  detached?: boolean;
  /** Something it started still runs with admin rights: keep the "Running as admin" strip with Stop. */
  admin?: boolean;
  startedAt: number;
  endedAt?: number;
  /** The last lines of output so far (the full log lives at logPath). */
  tail: string;
  logPath: string;
  /** The command line, so a card that never saw the tool call can name it. */
  command?: string;
  /** The one-line "what this does" the assistant gave the Bash call, when it gave one. */
  description?: string;
  /** Ended by an unhandled signal nobody sent ("Ended by SIGKILL", not a failure). A Stop is status 'stopped'. */
  signal?: string;
  /** The "still running" reminder went to the assistant: this no longer keeps the light green. */
  stillRunningNoticed?: true;
  /** Restored after an app restart: output no longer updates. */
  restored?: boolean;
  /** Ended unwatched: say "ended, exit code unknown". */
  exitUnknown?: boolean;
  /** A process holds the pid but cannot be proven the same (non-Linux): "may still be running", and no Stop. */
  maybeStillRunning?: boolean;
  /** From the saved record of a conversation not live here: no Stop. */
  viewOnly?: boolean;
}

/** Companion to `injected: 'specialist-report'`, so the card header is exact, not parsed from prose.
 *  `parentToolCallId` is the Task card that started the child. */
interface SpecialistInjectedMeta {
  /** Union discriminant, always absent here, so readers can write `meta.kind === 'shell'`. */
  kind?: undefined;
  childId: string;
  title: string;
  agentType: string;
  description?: string;
  status: 'completed' | 'failed';
  steps?: number;
  parentToolCallId?: string;
  /** Which run the report is for (1 = original, +1 per resume), to match durable receipts. */
  runNumber?: number;
}

/** Companion to `injected: 'shell-complete'`: all background commands ready at one idle boundary go out as one turn. */
interface ShellInjectedMeta {
  kind: 'shell';
  runs: Array<{
    shellId: string;
    toolUseId: string;
    exitCode?: number;
    stopReason?: ShellStopReason;
    elapsedMs: number;
    logPath: string;
  }>;
}

/** Companion to `injected: 'shell-running'`: STILL running at a LONG_RUN_NOTICE_MS mark. A different kind so it is
 *  never folded into a Bash card as finished. */
interface ShellRunningInjectedMeta {
  kind: 'shell-running';
  /** All marks ready at one idle boundary go out as one turn. */
  runs: Array<{ shellId: string; toolUseId: string; elapsedMs: number }>;
}

export type InjectedMeta = SpecialistInjectedMeta | ShellInjectedMeta | ShellRunningInjectedMeta;

/** The push event `native:shell-event` carries: one run record changed. */
export type ShellEvent = { sessionId: string; run: ShellRunView };

export interface ToolGroupState {
  id: string;
  toolIds: string[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  // Attached file paths, so UserMessage draws pills even for paths with spaces. Live bubble only.
  attachments?: string[];
  // "Ask about this" references ride inside `content` as an inline marker (compose-ref.ts).
}

// --- Command drawer / marketplace types ---

export interface SkillEntry {
  // Existing fields
  id: string;
  displayName: string;
  description: string;
  category: 'personal' | 'work' | 'development' | 'admin' | 'other';
  prompt: string;
  source: 'self' | 'project' | 'plugin' | 'marketplace';
  pluginName?: string;

  // Marketplace fields
  type: 'prompt' | 'plugin';
  author?: string;
  version?: string;
  rating?: number;
  ratingCount?: number;
  installs?: number;
  visibility: 'private' | 'shared' | 'published';
  installedAt?: string;
  updatedAt?: string;
  repoUrl?: string;

  // Curation fields from overrides/<id>.json; optional so older cache reads work.
  tags?: string[];
  tagline?: string;
  longDescription?: string;
  lifeArea?: string[];
  audience?: 'general' | 'developer';
  // When the listing first appeared in the store.
  publishedAt?: string;

  // Component inventory. `null` = extraction failed (hide "What's inside"); {} = no components.
  components?: SkillComponents | null;
  componentsError?: string;

  // UI "deprecated" badge.
  deprecated?: boolean;
  deprecatedAt?: string;

  // Hidden from the plugins grid because an Integrations tile shows it; still installable.
  integrationOnly?: boolean;

  // Source info for the file viewer. 'local' = subdir of wecoded-marketplace (sourceRef); 'url' = git URL;
  // 'git-subdir' = git URL (sourceRef) + sourceSubdir.
  sourceType?: string;
  sourceRef?: string;
  sourceSubdir?: string;
  // Which marketplace ('youcoded' or Anthropic's), so reconcileBundledPlugins picks the right repo.
  sourceMarketplace?: string;

  // Catalog block; absent = "a plugin, community, unchecked".
  catalog?: CatalogMeta;

  // The skill's own directory (holding SKILL.md). The native harness needs it: `prompt` is only the slash command.
  skillDir?: string;

  /** Installed but SKILL.md can't be read; a YouCoded-runtime chat can't start it. */
  unreadable?: boolean;

  // Installed plugin the server listed as unsafe (turned off).
  blocked?: { reason?: string };
}

// A slash command in the CommandDrawer; unlike SkillEntry it may be unclickable.
export type CommandEntry = {
  name: string;                   // '/compact', '/superpowers:brainstorm'
  description: string;
  source: 'youcoded' | 'filesystem' | 'cc-builtin';
  clickable: boolean;
  disabledReason?: string;        // populated when clickable=false
  aliases?: string[];             // e.g. /clear → ['/reset', '/new']
  /** 'claude-code' = needs a terminal; 'both' = also works in a YouCoded-runtime chat. Absent = unknown, so offered
   *  everywhere. */
  runsIn?: 'claude-code' | 'both';
};

export interface SkillFilters {
  type?: 'prompt' | 'plugin';
  category?: SkillEntry['category'];
  sort?: 'popular' | 'newest' | 'rating' | 'name';
  query?: string;
}

export interface ChipConfig {
  skillId?: string;  // optional — chips can exist without a backing skill (e.g., "Git Status" is just a prompt)
  label: string;
  prompt: string;
  hidden?: boolean; // "Set aside" in the chip editor, off the row (pick-menus-4); both stores keep raw JSON
}

export interface MetadataOverride {
  displayName?: string;
  description?: string;
  category?: SkillEntry['category'];
}

// Component of an installed marketplace package (plugin, theme, etc.)
interface PackageComponent {
  type: 'plugin' | 'theme';
  path: string;
}

// Tracked marketplace package — records what the marketplace installed
export interface PackageInfo {
  version: string;
  source: 'marketplace' | 'user';
  installedAt: string;
  removable: boolean;
  components: PackageComponent[];
  // Upstream commit installed (when the catalog listed one), compared by the Update check. Absent = nothing to say.
  commit?: string;
  // Themes: stamp of the store's file list at install, so an edit without a version bump shows Update. Absent = quiet.
  themeFingerprint?: string;
  // The plugin folder's git tree hash as listed when installed: moves exactly when its files do.
  tree?: string;
  // Fingerprint of the files as installed, so an update can tell the person's own changes and keep them.
  filesHash?: string;
  // Themes: the files the install wrote, so an update can remove the ones the new version dropped.
  themeFiles?: string[];
  // What the listing said it could do at install (abilityList), so an update that adds one asks first.
  abilities?: string[];
  // It was already marked Caution when installed, so the person saw that: no warning later.
  cautionAtInstall?: boolean;
  // Only these parts were installed (plugin-parts.ts); absent = all of it. Kept through updates.
  parts?: string[];
  // "Create your own": what this copy was made from.
  basedOn?: { id: string; name: string; version: string; contentId?: string };
  // The display name of a plugin the person made here.
  name?: string;
  // Plugin off-switch: turned off as unsafe; folder held aside and settings kept (plugin-blocklist.ts).
  turnedOff?: boolean;
  // 'pending': synced in config but not installed on this device.
  status?: 'installed' | 'pending';
}

export interface UserSkillConfig {
  version: 1 | 2;
  favorites: string[];
  /** The person's own named lists of listing ids (a part has its own id; themes are "theme:<slug>"). */
  lists?: Record<string, string[]>;
  /** Starred theme slugs: the Appearance panel (favorites-only) and the Library's favorites. */
  themeFavorites?: string[];
  /** Built-ins already starred once (offerNewBuiltinThemes, skill-config-store.ts). */
  themeFavoritesOffered?: string[];
  chips: ChipConfig[];
  overrides: Record<string, MetadataOverride>;
  privateSkills: SkillEntry[];
  // v2: unified package tracking (replaces installed_plugins)
  packages?: Record<string, PackageInfo>;
}

// The marketplace backend is the class `LocalSkillProvider` (main/skill-provider.ts).

// Discovery curation from featured.json in wecoded-marketplace (/feature).
export interface FeaturedHeroSlot {
  id: string;
  blurb: string;
  accentColor?: string;
}

interface FeaturedRail {
  title: string;
  description?: string;
  slugs: string[];
}

export interface FeaturedData {
  hero?: FeaturedHeroSlot[];
  rails?: FeaturedRail[];
  // Legacy, passed through for older clients.
  skills?: Array<{ id: string; tagline?: string }>;
  themes?: Array<{ slug: string; tagline?: string }>;
}

// Integrations. The 'plugin' kind wraps a marketplace plugin plus an optional post-install slash command.
type IntegrationKind = 'mcp' | 'shell' | 'http' | 'plugin';

interface IntegrationSetup {
  type: 'script' | 'api-key' | 'macos-only' | 'plugin';
  path?: string;
  requiresOAuth?: boolean;
  oauthProvider?: string;
  keyName?: string;
  // setup.type 'plugin': the plugin to install and a command to run afterwards.
  pluginId?: string;
  postInstallCommand?: string;
}

export interface IntegrationEntry {
  slug: string;
  displayName: string;
  tagline: string;
  longDescription?: string;
  kind: IntegrationKind;
  setup: IntegrationSetup;
  status: 'available' | 'planned' | 'deprecated';
  accentColor?: string;
  lifeArea?: string[];
  // Path under integrations/icons/ in the marketplace repo (resolved against raw.githubusercontent.com).
  iconUrl?: string;
  // Shown as "#tag" pills.
  tags?: string[];
  // Elsewhere the card shows "<platform>-only".
  platforms?: Array<'darwin' | 'linux' | 'win32'>;
}

export interface IntegrationIndex {
  version: string;
  integrations: IntegrationEntry[];
}

export interface IntegrationState {
  slug: string;
  installed: boolean;
  connected: boolean;
  lastSync?: string;
  error?: string;
}

// Drives ThinkingIndicator ('ok') vs the AttentionBanner. A classifier reads the PTY buffer; process exit sets
// 'session-died' directly. Add a state only together with its dispatcher (docs/chat-reducer.md).
export type AttentionState =
  | 'ok'              // Default — indicator renders if isThinking
  | 'stuck'           // Spinner stale ≥ 30s OR no spinner ≥ 20s while thinking
  | 'session-died'    // Process exited mid-turn
  // Native only: provider/stream failure ('session-error' event).
  | 'error'
  // Native only: the watchdog gave up waiting but the turn is STILL ALIVE: Retry, Stop or wait.
  | 'stalled';

// Mirrors the renderer's SessionStatusColor (StatusDot.tsx), duplicated so main need not import renderer code. Keep
// them in sync or the AttentionSummary payload rejects valid values.
export type SessionStatusDotColor = 'green' | 'red' | 'amber' | 'blue' | 'gray';

export interface AttentionSummary {
  anyNeedsAttention: boolean;
  perSession: Record<string, {
    attentionState: AttentionState;
    awaitingApproval: boolean;
    // The main window's dot colour, so the buddy's SessionStrip matches. Absent until reported.
    status?: SessionStatusDotColor;
  }>;
}

/** attention:presence: the front conversation, whether showing, whether just used, `hello` on open/return. */
export interface AttentionPresence { sessionId: string | null; front: boolean; input: boolean; hello?: boolean }

// attention:report, renderer → main (aggregated across windows). 'clear' = session removed.
export type AttentionReport =
  | {
      sessionId: string;
      attentionState: AttentionState;
      awaitingApproval: boolean;
      status?: SessionStatusDotColor;
    }
  | { sessionId: string; clear: true };

/** @public (backend-contract.ts, by import()) */
export interface AttentionApi {
  report(payload: AttentionReport): void;
  /** See AttentionPresence. */
  presence(payload: AttentionPresence): void;
  /** Main's aggregate, pulled once on mount (the push fires only on change). Empty where aggregation doesn't run
   *  (remote browsers, Android). */
  getSummary(): Promise<AttentionSummary>;
}

/**
 * The Linux/KDE buddy helper's status. `needed`: this app cannot move its own windows here (native Wayland only;
 * everywhere else the buddy works and no helper is mentioned). `supported`: a helper could work (KDE 6 Wayland),
 * asked only when needed. `installed` is truthful regardless, since a helper installed on Wayland stays in KDE
 * settings under X11 and Remove is the only way out.
 */
export interface BuddyHelperStatus {
  /** The app cannot position its own windows here, so a helper is required. */
  needed: boolean;
  /** A helper can work on this desktop at all (KDE Plasma 6 on Wayland). */
  supported: boolean;
  /** The helper script is loaded in the compositor right now. */
  installed: boolean;
  /** Why this desktop is unsupported — shown, never guessed at. */
  reason?: string;
  /** KDE did not answer, so `supported`/`installed` are unknown rather than "no". */
  unanswered?: boolean;
}

/**
/** What `show()` answers. `ok: false` = MAIN refused; other things than the settings screen switch the buddy on. */
/** Floating mascot window, or a taskbar/tray icon that opens the same chat. Renderer-owned preference, passed to
 *  show(). */
export type BuddyStyle = 'floating' | 'tray';

export interface BuddyShowResult {
  ok: boolean;
  /** Main's own words for the refusal. Surfaced as-is; never re-worded. */
  reason?: string;
  /** Refused only because KDE did not answer the check: keep the preference. */
  unanswered?: boolean;
}

/** A screen only the main window has, asked for from a buddy button. */
type BuddyScreen = 'resume' | 'providers' | 'local-models' | 'model' | 'terminal' | 'specialists' | 'agents' | 'assistants';
/** `keyBox`: open the OpenRouter key box too ("Paste a new key").
 *  @public (app-channel-types.ts and preload.ts, by import()) */
export type BuddyOpenMainRequest = { resume?: string; binding?: { providerId: string; modelId: string }; model?: string; show?: BuddyScreen; keyBox?: boolean; assistant?: string };
/** What main forwards to the main window for `show`. */
export type BuddyShowRequest = { type: '_BUDDY_SHOW'; show: BuddyScreen; keyBox?: boolean; assistant?: string; sessionId: string | null };

/** @public (backend-contract.ts, by import()) */
export interface BuddyApi {
  // The Linux/KDE helper. Optional because this screen also runs in remote browsers and Android, where `?.()` should
  // silently do nothing.
  helperStatus?(): Promise<BuddyHelperStatus>;
  installHelper?(): Promise<{ ok: boolean }>;
  // Takes the helper back out of KDE's settings (the AppImage has no uninstall step).
  removeHelper?(): Promise<{ ok: boolean }>;
  /** Reports whether the buddy was shown, so a refusal (Wayland without the helper) does not leave the switch "on".
   *  `style` omitted keeps the current one. */
  show(style?: BuddyStyle): Promise<BuddyShowResult | void>;
  hide(): Promise<void>;
  toggleChat(): Promise<void>;
  setSession(sessionId: string): Promise<void>;
  /** Switch the chat between its two sizes (the bar's size button); main answers on onChatSize. */
  toggleChatSize(): Promise<void>;
  getViewedSession(): Promise<string | null>;
  // Target position, not deltas, so HiDPI rounding cannot accumulate drift.
  moveMascot(target: { localDx: number; localDy: number }): void;
  onAttentionSummary(cb: (summary: AttentionSummary) => void): () => void;
  // Main hides, captures, restores and pushes the PNG path on BUDDY_ATTACH_FILE.
  captureDesktop(): Promise<string | null>;
  /** Null: the capture failed. */
  onAttachFile(cb: (filePath: string | null) => void): () => void;
  // ── Buddy upgrades (action bar, dismiss, dock/peek) ──
  /** Fire-and-forget: mascot renderer signals drag release (edge-snap check). */
  dragEnded(): void;
  /** Fire-and-forget: mascot renderer reports whether the pointer is over his
   *  drawn body, so main can let clicks on the empty rest of his window pass
   *  through to whatever is behind (Windows/macOS). */
  mascotHit(over: boolean): void;
  /** Restore + focus main; a buddy resume is re-resolved through main's admission flow. */
  openMain(request?: BuddyOpenMainRequest): Promise<void>;
  /** Hide the buddy for this app run only (preference stays enabled). */
  dismiss(): Promise<void>;
  getStatus(): Promise<{ dismissed: boolean; visible: boolean }>;
  onStatusChanged(cb: (s: { dismissed: boolean; visible: boolean }) => void): () => void;
  onBarState(cb: (s: { visible: boolean; under?: boolean }) => void): () => void;
  onMascotState(cb: (s: { mode: 'free' | 'docked' | 'peeking'; edge: string | null }) => void): () => void;
  /** `mascot`: which side of the chat he is on, so the chat grows out of him. */
  onChatState(cb: (s: { visible: boolean; mascot?: 'above' | 'below'; resize?: 'out' | 'in' }) => void): () => void;
  onChatSize(cb: (size: 'small' | 'large') => void): () => void;
  onFocusSession(cb: (sessionId: string) => void): () => void;
  /** The buddy chat is showing this session, so the window that owns it counts it as seen (clears its blue dot). */
  onSeenInBuddy(cb: (sessionId: string) => void): () => void;
}

// Component inventory for the "What's inside" peek (extract-components.js); `null` = extraction failed, hide it.
export interface SkillComponents {
  skills: string[];
  hooks: string[];
  commands: string[];
  agents: string[];
  mcpServers: string[];
  hasHooksManifest: boolean;
  hasMcpConfig: boolean;
}

// Session flag names; the server rejects any other. Add here and in the renderer's pill list.
export type SessionFlagName = 'complete' | 'priority';
export const SESSION_FLAG_NAMES: SessionFlagName[] = ['complete', 'priority'];

/** Fallback when a host answers `supported: false` without a reason (Android has no tags/notes yet). Shared by the
 *  IPC and WS handlers and the tooltip. */
export const META_UNSUPPORTED_FALLBACK =
  "Tags and notes aren't available for this session.";

/** A chat that was open at quit and could not start at this launch (session:reopen-list): it keeps its tab. */
export interface ReopenEntry {
  id: string; skipPermissions: boolean; provider: Exclude<SessionProvider, 'shell'>; name: string; cwd: string; projectSlug: string;
  /** Where it sat among the chats open at quit. */ place: number;
  /** The start's own failure, worded by the window as a failed resume is. */ error: string;
}

/** session:get-meta result. `supported: false` means writes will be REFUSED for
 *  this session — render the controls disabled rather than accepting edits. */
export interface SessionMetaResult {
  tags: string[];
  note: string;
  /** Flags set. Optional: older peers and Android omit it (= none). */
  flags?: Partial<Record<SessionFlagName, boolean>>;
  /** The name / colour of each applied tag, as the device that answered knows them.
   *  WHY (Mesh): a device only WATCHING a chat has its own tag list, which does not hold the
   *  other device's tags, so the ids alone drew no chips. OPTIONAL: older hosts omit it. */
  tagDefs?: import('./tags').TagRecord[];
  /** MISSING counts as supported (older peers); only `false` disables. */
  supported?: boolean;
  /** Why writes are unsupported, from the answering backend; hosts differ. */
  unsupportedReason?: string;
  /** Unsupported, but the name can still be changed (a terminal's tab). */
  renamable?: boolean;
  /** Tags/note could NOT be read. WHY separate from `supported`: read as "no note", a later write would replace the
   *  real one. */
  unreadable?: string;
}

export interface PastSession {
  /** True when `name` is only the first message the transcript holds (no saved topic or rename). The shared (Mesh) title may take its place on chats the Mesh carries. */
  nameIsFallback?: true;
  /** Claude Code's internal session ID (JSONL filename without extension) */
  sessionId: string;
  /** Human-readable name from topic file, or 'Untitled' */
  name: string;
  /** Project directory slug (e.g. 'C--Users-alice') */
  projectSlug: string;
  /** Display-friendly project path derived from slug */
  projectPath: string;
  /** Last modified timestamp (epoch ms) */
  lastModified: number;
  /** File size in bytes — proxy for conversation length */
  size: number;
  /** User-set flags. `complete` hides from resume menu; `priority` pins to top.
   *  Multiple flags per session are allowed. */
  flags?: Partial<Record<SessionFlagName, boolean>>;
  /** `'claude'` or `'native'`; drives the badge and resume path. `string` because store rows supply it. */
  provider?: string;
  /** Native only: stored preset id (incl. legacy 'chat'). */
  harnessId?: string;
  /** Applied custom-tag ids (from the conversation store's `tag:<id>` flag
   *  keys). Resolved to labels/colors by the renderer via the tag registry. */
  tags?: string[];
  /** User's freeform note for this session ('' / absent = none). */
  note?: string;
  /** Last device that ran a turn (store rows). */
  device?: string;
  /** Project folder not on THIS device: Resume disabled. */
  missingProject?: boolean;
  /** The chat was written here and its folder has since been moved, renamed or deleted. */
  folderGone?: boolean;
  /** Folder is here but the transcript has not synced into ~/.claude/projects yet: Resume disabled. */
  notSyncedYet?: boolean;
  /** Model of the last turn, from the store record; pre-fills the resume selector. */
  lastUsedModel?: PortableModelRef;
  /** Git branch at the last message (the transcript's `gitBranch`); absent for native, store-only rows or none recorded. */
  branch?: string;
  /** When it began (ms), from its Conversation Store record. */
  created?: number;
  /** Set only by `session:browse` with `includeOpen`: this conversation is open right now. */
  open?: boolean;
  /** With `open`: the id of the chat showing it, to switch to. */
  openSessionId?: string;
  /** Mesh only (set by `session:browse` when this device is paired with another): which device runs the chat and whether it is here. Absent otherwise, so the row is exactly today's. */
  mesh?: import('./mesh-devices-types').MeshChatFact;
}

// IPC channel names live in backend-contract.ts.
export { IPC } from './backend-contract';

// Performance / GPU configuration snapshot — returned by performance:get-config.
// multiGpuDetected: false means the Performance section in Settings is hidden.
export interface PerformanceConfigSnapshot {
  preferPowerSaving: boolean;
  appliedAtLaunch: boolean;
  multiGpuDetected: boolean;
  gpuList: string[];
}

// --- Window registry / detach types ---

export interface WindowInfo {
  id: number;           // BrowserWindow webContentsId
  label: string;        // e.g. "window 2" (creation order)
  createdAt: number;
}

export interface WindowDirectoryEntry {
  window: WindowInfo;
  sessions: SessionInfo[];
}

export interface WindowDirectory {
  leaderWindowId: number;
  windows: WindowDirectoryEntry[];
}

export interface SessionOwnershipAcquired {
  sessionId: string;
  sessionInfo: SessionInfo;
  /** True when the window was just created for this session (skip replay delay UI). */
  freshWindow: boolean;
}

// Discriminator for development-flow IPC payloads.
export type DevIssueKind = 'bug' | 'feature';
