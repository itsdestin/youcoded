// The seam between the app's session code (main/ipc-handlers.ts, which owns the session manager, the session records and the channel table) and the Mesh
// (which must not import any of that). Electron-free and tiny on purpose: the app BINDS what it can do, the mesh service ASKS for it, and nothing else crosses.
//
// Two directions:
//   app -> mesh  `notifyPublish`: every numbered event of every session (called from publish.ts's `toMesh` leg). The mesh service listens with `onSessionPublish` and
//                forwards the events of chats this device hosts to the devices watching them. With nobody listening this is a no-op loop over an empty set.
//   mesh -> app  `bindMeshHost`: what the host side needs from the app: which session runs a chat, the snapshot, and running a peer's call through the channel table.
//
// SHIPS SWITCHED OFF: nothing here does anything unless the mesh service (test mode, replicator on) listens, and the app binds only the functions.
import type { PeerContext } from './policy';
import type { SessionProxy } from './proxy';
import type { WatchScreen } from '../../../shared/watch-screen';

export interface MeshHostApp {
  /** The app's session id for a chat id (`claude-code:<id>` / `native:<id>`) that THIS device runs, or null. */
  sessionIdForChat(chatId: string): string | null;
  /** The reverse: the chat id of an app session, or null when it has none the mesh knows (a plain terminal). */
  chatIdForSession(sessionId: string): string | null;
  /** The snapshot a watcher is filled from (the session:open answer), served for a peer. */
  open(sessionId: string, peer: PeerContext): Promise<unknown>;
  /** Folders a message's attachment may sit in for this session: the upload folder and the chat's project (Destin, watching deck W-13, 2026-12-07: full parity). Absent = no attachment is ever allowed. */
  attachmentRoots?(sessionId: string): string[];
  /** The project folder of this session, which an @-mention in a message is resolved against. */
  projectDir?(sessionId: string): string | undefined;
  /** True for a file that must never be handed to another device whatever folder it is in (the app's sensitive-file list). */
  attachmentDenied?(resolvedPath: string): Promise<boolean>;
  /** Write an uploaded attachment into the upload folder with the SAME code, cap and folder limits as a phone's `file:upload`, and answer the path on this device. Throws `{ refusal }` when it cannot. */
  saveUpload?(name: string, bytes: Buffer): Promise<{ path: string }>;
  /**
   * The person CLOSED this chat on one of their devices: `instances` are the opens the closed marks name. Ends the live session here ONLY if it is one of those opens (a newer open is never touched), with the
   * app's own teardown, and drops those opens from Welcome back, so a device that was off does not offer them as open when it is back.
   */
  closeChat?(chatId: string, instances: readonly string[]): Promise<void>;
  /** This computer's record of the chat's latest open (session-opens.ts), or null when it has none. */
  latestOpen?(chatId: string): Promise<string | null>;
  /** While on, what starts for this chat is its latest open and not a new one. */
  restarting?(chatId: string, on: boolean): void;
  /** Its chat has been started again: a tab still showing this run, if it crashed, goes. */
  dropCrashedTab?(sessionId: string): void;
  /** The chat moved to another device. */
  forgetOpen?(chatId: string): void;
  /** A person sent this session a message; `by` is the paired device it came from, or 'here'. */
  noteSaid?(sessionId: string, by: string): void;
  /** How many messages a person has sent in the session's open. */
  saidOf?(sessionId: string): number;
  /** A person's press (at `act`) is about to start this chat here (session-opens.ts). */
  takingOver?(chatId: string, act: number | null): void;
  seenClose?(chatId: string, at: number): void;
  outlived?(chatId: string, closedAt: readonly number[]): Promise<string | undefined>;
  usedSince?(chatId: string, open: string, seen: number, closer: string): Promise<boolean>;
  /** Which OPEN of a live session this is (a token minted when the session started; a restart or a re-open is a new one), or null. */
  instanceOf?(sessionId: string): string | null;
  /** This session's terminal screen as drawn (for the look-only view on another device), or null when it has none. */
  terminalScreen?(sessionId: string): (WatchScreen & { gen: number }) | null;
  /** A watching device's narrow screen wants this width; null gives it back (session-manager.ts). */
  lendWidth?(sessionId: string, cols: number | null): void;
  /** Run a table channel for a peer (only `peerAllowed` entries run; see channel-table.ts). */
  call(peer: PeerContext, channel: string, payload: unknown): Promise<unknown>;
  /** When this session was started on this device. */
  startedAt?(sessionId: string): number | undefined;
}

let hostApp: MeshHostApp | null = null;
let hostView: MeshHostApp | null = null;
export function bindMeshHost(next: MeshHostApp | null): void { hostApp = next; hostView = null; }

/**
 * WHY chat aliases (live bug, 2026-12-10): when a chat comes back to a device that still holds an older file of it, the transcript is placed BESIDE that file under a FRESH conversation id and the window resumes THAT id.
 * The app then knows the running session as conversation P, while the chat (and every other device) calls it claude-code:<original id>. Without a bridge between the two, the host could not answer
 * "which session runs this chat?": every watch request tried an on-demand start and was told "gone", and a close could not name its chat. The mesh service registers what it knows (the placed file's id for a chat).
 */
export interface ChatAliases { chatOfConversation(conversationId: string): string | null; conversationOf(chat: string): string | null }
const aliasSources = new Set<ChatAliases>();
export function registerChatAliases(a: ChatAliases): () => void { aliasSources.add(a); return () => { aliasSources.delete(a); }; }
const CC = 'claude-code:';
/** The app's host seam with the chat/conversation aliases applied to the two lookups every caller uses. */
export function meshHost(): MeshHostApp | null {
  if (!hostApp) return null;
  if (hostView) return hostView;
  const base = hostApp;
  hostView = {
    ...base,
    sessionIdForChat(chat) {
      const direct = base.sessionIdForChat(chat); if (direct || !chat.startsWith(CC)) return direct;
      for (const a of aliasSources) { const conv = a.conversationOf(chat); if (conv && conv !== chat.slice(CC.length)) { const s = base.sessionIdForChat(CC + conv); if (s) return s; } }
      return null;
    },
    chatIdForSession(sessionId) {
      const c = base.chatIdForSession(sessionId); if (!c || !c.startsWith(CC)) return c;
      for (const a of aliasSources) { const orig = a.chatOfConversation(c.slice(CC.length)); if (orig) return orig; }
      return c;
    },
    // (closeChat, copied by the spread above, finds its session through `this`, which is this view: so a close of a taken-over chat finds its session too)
  } as MeshHostApp;
  return hostView;
}

/** The WATCHING side of the same seam: what the app does with a proxy (shows the chat in a window). Bound by the app; the mesh test-control route asks for it. No screen reaches it yet. */
export interface MeshWatcherApp {
  show(proxy: SessionProxy, o: { windowId?: number; name?: string; cwd?: string; provider?: 'claude' | 'native' | 'antigravity'; replacesTab?: string; stillWanted?: () => boolean; restored?: { tab: string; place: number; instance?: string; page: () => Promise<import('../../../shared/types').TranscriptPageResult | null> } }): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string; sessionId?: string }>;
  close(sessionId: string): void;
  /** See RemoteChats.front. */
  front?(sessionId: string, windowId: number | undefined): void;
  /** This device now runs the chat itself: close this device's watch tabs of it (one chat, one tab). */
  closeWatchesOf?(chatId: string, focusSessionId?: string): void;
  /** That computer is no longer in the group: take away the cards its chats were showing here. */
  dropCardsOf?(deviceHex: string): void;
  /** The chat's name is now this: its open tabs show it. See mesh-records-bridge.ts `shown`. */
  renameTabsOf?(chatId: string, title: string, how: { renamed: boolean; adopted: boolean }): void;
  /** A chat this device was running moved away: the window's old tab `endedSessionId` has ended and the chat now shows in the new watch tab `focusSessionId`. Sent as the old tab's end-of-tab event WITH the new tab named, so the window carries the typed text there. */
  endedInto?(windowId: number, endedSessionId: string, focusSessionId: string): void;
}
let watcherApp: MeshWatcherApp | null = null;
export function bindMeshWatcher(next: MeshWatcherApp | null): void { watcherApp = next; }
export function meshWatcher(): MeshWatcherApp | null { return watcherApp; }

// WHY (run 12): Claude Code resumes a chat by copying the file it was started on into a NEW file under a fresh session id and writing every later turn there. The app says so here (from the SessionStart hook) and
// the mesh service makes that new file the chat's file, so the chat's newest copy holds the new turns. `startedOn` = the file the session was started on (null when not a resume), `file` = where it writes now.
export interface TranscriptStart { desktopId: string; claudeId: string; file: string; startedOn: string | null }
const transcriptListeners = new Set<(t: TranscriptStart) => void>();
/** WHY (review of run 12's fix): only a session's FIRST start, as a resume, with a known start file, can be the one that resumed the file the mesh placed. A later SessionStart (Claude Code's own Resume list used inside the terminal, /clear) names another conversation and must bind nothing. */
export function shouldReportTranscriptStart(a: { hook: string | undefined; source: string | undefined; firstStart: boolean; startedOn: string | null }): boolean {
  return a.hook === 'SessionStart' && a.source === 'resume' && a.firstStart && !!a.startedOn;
}
export function onTranscriptStart(cb: (t: TranscriptStart) => void): () => void { transcriptListeners.add(cb); return () => { transcriptListeners.delete(cb); }; }
export function notifyTranscriptStart(t: TranscriptStart): void { for (const cb of [...transcriptListeners]) cb(t); }

export type SessionPublishListener = (sessionId: string, seq: number | null, push: { type: string; payload: unknown }) => void;
const listeners = new Set<SessionPublishListener>();
/** The mesh service listens; returns the way to stop. */
export function onSessionPublish(cb: SessionPublishListener): () => void { listeners.add(cb); return () => { listeners.delete(cb); }; }
/** publish.ts calls this for every numbered session event. */
export function notifyPublish(sessionId: string, seq: number | null, push: { type: string; payload: unknown }): void { for (const cb of [...listeners]) cb(sessionId, seq, push); }

type AfterExitListener = (sessionId: string, push: { type: string; payload: unknown }) => void;
const afterExitListeners = new Set<AfterExitListener>();
export function onAfterExit(cb: AfterExitListener): () => void { afterExitListeners.add(cb); return () => { afterExitListeners.delete(cb); }; }
/** What happens to a session once its program is gone: it has no record any more, so publish.ts cannot carry it. */
export function notifyAfterExit(sessionId: string, push: { type: string; payload: unknown }): void { for (const cb of [...afterExitListeners]) cb(sessionId, push); }

// Destin, watching deck W-13: full parity. The status numbers (context %, usage windows, git branch, session stats) of every chat this device runs, as the 10-second status push builds them. The service reads the
// chats that someone is watching out of it and forwards just those (router.pushStatus). With nobody listening this is an empty loop.
export interface HostStatusData { contextMap?: Record<string, number | null>; gitBranchMap?: Record<string, string | null>; sessionStatsMap?: Record<string, unknown>; permissionModeMap?: Record<string, string>; usage?: unknown; chatgptUsage?: unknown }
export type StatusListener = (data: HostStatusData) => void;
const statusListeners = new Set<StatusListener>();
export function onHostStatus(cb: StatusListener): () => void { statusListeners.add(cb); return () => { statusListeners.delete(cb); }; }
export function notifyHostStatus(data: HostStatusData): void { for (const cb of [...statusListeners]) cb(data); }

// WHY (Mesh live check, 2026-12-08): pin, complete and tags of a chat are stored on the device running it, but a device WATCHING the chat read its own (empty) store and showed them off.
// The running device now says "this conversation's flags/tags/note changed" through this seam; the mesh service turns it into a status push the watcher answers by reading the running device again.
export type MetaListener = (conversationId: string) => void;
const metaListeners = new Set<MetaListener>();
export function onHostMeta(cb: MetaListener): () => void { metaListeners.add(cb); return () => { metaListeners.delete(cb); }; }
/** `conversationId` is the Claude conversation id the store keys the change by. */
export function notifyHostMeta(conversationId: string): void { for (const cb of [...metaListeners]) cb(conversationId); }
