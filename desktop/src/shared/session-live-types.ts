// The shared lines and live facts a session's record publishes (`session:live`). The computer says each ONCE as a
// numbered event, so every screen draws it in the same place and a later screen gets those still true
// (main/session-open.ts).
import type { InputBlock } from './cc-input-focus';
import type { NativeStartupState } from './native-startup';
import type { BrowserPrompt } from './browser-types';
import type { MediaAskFact, MediaJobFact } from './media-types';

// Types only: nothing here runs. In shared/ because the renderer reads them and renderer code does not import from main/.

/** One message waiting behind the running turn (native sessions): what the docked strip draws. */
export interface QueuedItem { queueId: string; content: string; timestamp: number; sendEpoch?: string; sendId?: string; attachments?: string[]; status?: 'waiting' | 'delivering' | 'uncertain'; editing?: boolean; paused?: boolean; /** Paused, but it can still send without the person (see pauseEndsByItself). */ resumes?: true; /** Kept and not sent until the person says so. */ held?: true; /** A Stop caught this before Claude Code got it: held, and its sender takes the words back. */ takenBack?: true; /** One plain sentence about THIS message (why it waits or was not sent). */ notice?: string }

export interface PromptCardButton { label: string; input: string; submitInput?: string; pick?: { signature: string; index: number } }

/** `offer` = not pressed; `waiting` = counting down; `missed` = the reset passed unsent (app closed, asleep, blocked). */
export interface LimitResumeView { phase: 'offer' | 'waiting' | 'missed'; resetsAt: number }
export type LimitResumeAction = 'arm' | 'cancel' | 'continue';

export type SessionLiveBody =
  /** Confirmed addressed API abort: lifecycle only, not a fabricated transcript/history record. */
  | { kind: 'stop-confirmed'; id: string; userUuid: string; at: number }
  /** History may be open while optional tool connections are not ready for a turn. */
  | { kind: 'native-startup'; state: NativeStartupState }
  /** The queue as it is NOW (a snapshot, so a screen that missed events is right after the next one). Native sessions only. */
  | { kind: 'queue'; queue: QueuedItem[]; queueIdentity?: { queueId: string; sendEpoch: string }; paused?: boolean; /** Recent sends and the transcript line each became (Claude Code queue). */ bound?: { sendId: string; uuid: string }[]; /** Sends Claude Code has, or is being given, that the strip does not list. */ sending?: string[]; /** Claude Code queue only: how many messages still wait for their turn, and how many were handed to Claude but have no transcript line yet (an accepted one is hidden from `queue` until its line arrives). A move must wait for both. */ pending?: { waiting: number; delivered: number } }
  /** The session's model changed: the raw model id or alias the chip is drawn from. */
  | { kind: 'model'; model: string }
  /** The thin "Model switched to Opus" divider. `id` is deterministic, so a replay cannot draw it twice. */
  | { kind: 'model-switch'; id: string; label: string; /** when the host drew it (ms), so a replay shows the time it happened, not the time of the fill */ at?: number }
  /** Claude Code refused the model switch the host announced: take that divider back. */
  | { kind: 'model-switch-retract'; id: string }
  /** Something was typed into a chat that may take nothing until "Continue here": the window shows that question. */
  | { kind: 'mesh-needs-continue'; chatId: string }
  | { kind: 'mesh-update-needed'; chatId: string }
  /** The "Conversation cleared" divider (Claude Code: SessionStart hook; native: `context-clear`). */
  | { kind: 'clear'; id: string; /** when it happened (ms); see model-switch */ at?: number }
  /** A compaction began: draw the spinner. The "Compacted" note itself comes from the transcript's own compaction line. */
  | { kind: 'compact-start'; id: string; startedAt?: number }
  /** A compaction ended WITHOUT a summary line (stopped or refused): take the spinner away. */
  | { kind: 'compact-end'; id: string; outcome: 'cancelled' | 'failed' }
  /** A card for a question Claude Code is asking in its own terminal (usage limit, trust folder, resume, ...). */
  | { kind: 'prompt-show'; promptId: string; /** minted by the running device when the card appears: names THIS showing of the card (the id is made from the options, so a later card can share it) */ instance?: string; title: string; description?: string; buttons: PromptCardButton[]; defaultIndex?: number }
  | { kind: 'prompt-dismiss'; promptId: string }
  /** "Continue when my limit resets" (main/limit-resume.ts): what the row under a stopped chat shows; null = nothing. */
  | { kind: 'limit-resume'; limit: LimitResumeView | null }
  /**
   * The computer's own reading of a Claude Code turn: "may be stuck" (the spinner stopped moving, or nothing at all came from Claude Code),
   * or back to ok. Sent only when it changes; the computer is the ONLY writer of this reading.
   */
  | { kind: 'attention'; state: 'ok' | 'stuck' }
  /**
   * What holds the keyboard of a Claude Code terminal (cc-input-focus.ts), or `null` = the message box is live. The
   * computer is the only reader (session-screens.ts), so a phone, with no terminal, can still refuse a send.
   */
  | { kind: 'input-block'; block: InputBlock | null }
  /** The Browser is waiting on the person, or `null` once answered/withdrawn. A session fact so a phone gets the card. */
  | { kind: 'browser-ask'; prompt: BrowserPrompt | null }
  /** The media money card this conversation waits on, or `null` once answered, withdrawn or timed out. */
  | { kind: 'media-ask'; ask: MediaAskFact | null }
  /** Videos being made (or just finished/lost). The poller lives in main and outlasts the tool call, so a later
   *  window gets the list replayed. */
  | { kind: 'media-jobs'; jobs: MediaJobFact[] }
  /** A running workflow's progress (main/workflow-watcher.ts): a snapshot by Workflow call id, sent on change. */
  | { kind: 'workflow'; toolUseId: string; progress: import('./workflow-plan').WorkflowProgress }
  /** What a Claude Code conversation has running in the background now (shared/running-work.ts). A snapshot: it replaces the last one. */
  | { kind: 'running-work'; work: import('./running-work').RunningWork };

export type SessionLive = { sessionId: string } & SessionLiveBody;


