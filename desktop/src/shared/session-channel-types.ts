// Request/response rows of the session:*, session-naming:* and transcript:* channels; ChannelTypes extends this.
import type { ReopenEntry,
  SessionInfo, SessionCreateResult, SessionMetaResult, PastSession,
  TranscriptPageRequest, TranscriptPageResult,
} from './types';
import type { CreateSessionOpts } from '../main/session-manager';
import type { OpenRequest, OpenReply } from './session-open-types';
import type { SendOutcomesReply } from './send-outcome-types';
import type { PromptAnswerRequest, PromptAnswerResult } from './prompt-answer-types';
import type { ClaudeControlRequest, ClaudeControlResult } from './claude-control-types';

/** What a session-meta write answers: `ok:false` carries the reason a screen can show. */
type SessionWriteResult = { ok: true } | { ok: false; error: string };

/** "Save as document" (main/chat-export.ts). `provider`/`projectSlug` only matter for a chat that is not open. */
export interface ChatExportRequest { sessionId: string; title: string; provider?: string; projectSlug?: string }
/** `saved: true`: the computer's window wrote the file itself. `saved: false`: the asking screen saves `markdown`. */
export type ChatExportResult =
  | { ok: true; saved: true; fileName: string }
  | { ok: true; saved: false; fileName: string; markdown: string }
  | { ok: false; canceled: true }
  | { ok: false; error: string };

/** The naming preference as the Assistant settings screen reads it. */
interface SessionNamingPreference {
  mode: unknown;
  model: { runtime: 'native'; providerId: string; modelId: string } | null;
}

/** What a `session:destroy` ends. A built-in chat has ONE id on every device, so the view of it from another device and the chat running here cannot be told apart by id: every caller says which.
 *  `userClose` = the person's own close (tab X, dropdown, phone): whatever the tab shows, and the person's other devices are told. */
export type SessionEnd = { userClose: boolean } | { only: 'view' | 'running' };

export interface SessionChannelTypes {
  // Lifecycle. A phone may create (except a plain terminal), destroy and list — as before.
  'session:create': { request: CreateSessionOpts; response: SessionCreateResult };
  'session:destroy': { request: { sessionId: string; userClose?: boolean; only?: 'view' | 'running' }; response: boolean };
  'session:list': { request: void; response: SessionInfo[] };
  'session:selected': { request: { sessionId: string | null }; response: void };
  'session:switch': { request: { sessionId: string }; response: { ok: true } };
  'session:claude-control': { request: { sessionId: string; request: ClaudeControlRequest }; response: ClaudeControlResult };
  // Terminal traffic: fire-and-forget on every door.
  'session:input': { request: { sessionId: string; text: string; /** a typed chat command; accepted but unread, the divider comes from the transcript */ notice?: 'model-switch'; /** the phone's id for this send, so it can ask later whether the computer got it */ sendId?: string }; response: void };
  'session:resize': { request: { sessionId: string; cols: number; rows: number }; response: void };
  'session:terminal-ready': { request: { sessionId: string }; response: void };
  // Terminal flow control (desktop window only; a phone's copy is refused silently, so a slow phone can never brake the desktop's program).
  'session:terminal-ack': { request: { sessionId: string; chars: number }; response: void };
  'session:terminal-repaint': { request: { sessionId: string }; response: void };
  'session:terminal-looked': { request: { sessionId: string }; response: void };
  'session:note-send-refused': { request: { sessionId: string; reason: string }; response: void };
  'models:available': { request: { sessionId: string }; response: import('../main/ipc/peer-actions').HostModels };
  'mode:set': { request: { sessionId: string; setting: 'fast' | 'effort'; value: string }; response: { status: 'done' } | { status: 'refused'; reason: string; message: string } };
  'mode:cycle': { request: { sessionId: string }; response: { status: 'done' } | { status: 'refused'; reason: string; message: string } };
  'session:terminal-key': { request: { sessionId: string; key: string }; response: { status: 'done' } | { status: 'refused'; reason: string; message: string } };
  'prompt:menu': { request: { sessionId: string; requestId: string }; response: import('../renderer/parser/plan-menu-parser').PlanMenuRead };
  'prompt:answer': { request: { sessionId: string; request: PromptAnswerRequest }; response: PromptAnswerResult };
  'session:menu-lock': { request: { sessionId: string; holder: string; action: 'acquire' | 'release' }; response: boolean };
  // Browsing and history.
  // includeOpen: also list the chats open right now, marked `open` (a page's chat list).
  'session:browse': { request: { includeOpen?: boolean } | void; response: PastSession[] };
  // The Resume screen's Skip permissions switch starts on what will really happen (main/resume-mode-sources.ts).
  'session:resume-mode': { request: { sessionId: string; projectPath: string }; response: { skipPermissions: boolean | null } };
  'transcript:page': { request: TranscriptPageRequest; response: TranscriptPageResult };
  'session:export-document': { request: ChatExportRequest; response: ChatExportResult };
  // The one way a screen is filled: see main/session-open.ts.
  'session:open': { request: OpenRequest; response: OpenReply };
  // `session:open` starts a watch; there is no separate "watch" call, which would deliver events with no history.
  'session:unwatch': { request: { sessionId: string }; response: { ok: true } };
  // "Did the computer get my message?"
  'session:send-outcomes': { request: { sessionId: string; ids: string[]; epoch?: string }; response: SendOutcomesReply };
  // Tags, notes, flags and names.
  'session:set-flag': { request: { sessionId: string; flag: string; value: boolean }; response: SessionWriteResult };
  'session:set-tag': { request: { sessionId: string; tagId: string; value: boolean }; response: SessionWriteResult };
  'session:set-note': { request: { sessionId: string; note: string }; response: SessionWriteResult };
  'session:reopen-list': { request: void; response: ReopenEntry[] };
  'session:forget-reopen': { request: { ids: string[] }; response: { ok: boolean } };
  'session:get-meta': { request: { sessionId: string }; response: SessionMetaResult };
  'session-naming:get': { request: void; response: SessionNamingPreference };
  'session-naming:set': { request: { value: unknown }; response: SessionWriteResult };
  'session-naming:title': { request: { sessionId: string; fallback: string }; response: { title: string; manual: boolean } };
  'session:peer-titles': { request: void; response: Record<string, string> };
  'session:limit-resume': { request: { sessionId: string; action: import('./session-live-types').LimitResumeAction }; response: { ok: boolean } };
  'session:workflow-stop': { request: { sessionId: string; name?: string }; response: import('./workflow-stop-driver').WorkflowStopResult };
  'session-naming:rename': { request: { sessionId: string; title: string }; response: { ok: true; name: string } | { ok: false; error: string } };
  // Welcome back: the conversations open at the last shutdown (the computer's own screen).
  // Each row also says whether that session ran with Skip permissions on.
  /** The installed programs a new terminal can start with. The computer's own windows only. */
  'session:terminal-programs': { request: void; response: Array<{ id: string; name: string }> };
}
