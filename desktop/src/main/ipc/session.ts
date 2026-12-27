// session.ts — the conversation channels (session:*, session-naming:*, transcript:page and
// transcript:read-meta), one table entry each, served to the computer's windows and to a phone.
//
// Bodies that need registerIpcHandlers' private state stay there and arrive through bindSessionOps.
import { meshKindOf } from '../../shared/mesh-chat-kind';
import { noteFolderUsed } from '../folders-service';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { tagFlagKey } from '../../shared/tags';
import { listTagsForHost } from '../conversations/tag-registry-service';
import { SESSION_FLAG_NAMES, type SessionFlagName, type SessionInfo, type SessionProvider, type TranscriptPageRequest, type TranscriptPageResult } from '../../shared/types';
import { listPastSessions, SAFE_ID_RE } from '../session-browser';
import type { Publish } from '../publish';
import type { SessionLiveFacts } from '../session-live';
import type { SessionScreens } from '../session-screens';
import type { LimitResume } from '../limit-resume';
import { openSession, openPtyOnly, type NativeLive } from '../session-open';
import { isSendId, SEND_OUTCOMES_MAX_IDS } from '../../shared/send-outcome-types';
import { autoCompactSizes } from '../claude-auto-compact';
import { AUTO_COMPACT_BUSY, isClaudeControlRequest, type ClaudeControlRequest, type ClaudeControlResult } from '../../shared/claude-control-types';
import type { SessionRecords } from '../session-record';
import { menuAnswerLock } from '../menu-answer-lock';
import { terminalInputHold } from '../terminal-input-hold';
import { stopWorkflow } from '../../shared/workflow-stop-driver';
import { shareInFlight } from '../share-in-flight';
import { perfMark } from '../perf-marks';
import { isAutomationSlug } from '../slug-encoding';
import { getConversationStore, noteFlagChanged, noteSessionNote, emitConversationMetaChanged } from '../conversations/service';
import type { SessionManager } from '../session-manager';
import type { NativeSessionHost } from '../harness/native-session-host';
import type { WindowRegistry } from '../window-registry';
import type { WelcomeBackStore } from '../welcome-back-store';
import { loadPeerTitles } from '../peer-sessions';
import { unopenedChats } from '../reopen-open-chats';
import { defineChannel, type MainChannelDef } from './channel-def';
import { noteMilestone } from '../analytics-service';
import { detectTerminalPrograms } from '../terminal-programs';
import { remoteChats, PHONE_VIEW } from '../mesh-remote-chats';
import { forwarded, ifWatched, meshMoveHold, movingWords, watchFailureText } from './watched';

/** A submitted line counts as a message; a bare prompt answer (Enter, a number, y/n) does not. */
const isSubmittedLine = (text: unknown): boolean => typeof text === 'string' && text.includes('\r') && !/^\s*(\d{1,2}|y|n|yes|no)?\s*$/i.test(text);
export { meshMoveHold, movingWords };
import { meshHost, notifyAfterExit, notifyHostMeta } from '../mesh/watch/app-bridge';
import { activeMeshUi } from '../mesh/active';
import { reportFailure } from '../report-failure';
import { isVisit, withMeshChats } from '../mesh-lists';
import { log } from '../logger';
import { SEND_REFUSALS } from '../../shared/send-refusal';
import { answerAfterStoppedRefusal } from '../claude-stopped-refusal';

/** What registerIpcHandlers hands over: the shared maps and objects, and the few bodies that lean on
 *  its private state. A phone and the computer's windows reach the same ones. */
export interface SessionOps {
  queueAction?: import('../../shared/conversation-queue-channel-types').ConversationQueueBridge['action'];
  // createSession is here for engine:run-in-terminal's plain shell.
  sessionManager: Pick<SessionManager, 'listSessions' | 'sendInput' | 'resizeSession' | 'terminalLooked' | 'getSession' | 'createSession' | 'control' | 'isControlReady' | 'claudeBridgeForQueues'> & Partial<Pick<SessionManager, 'talkOnlyBlocks'>>;
  /** desktop session id -> conversation id (session-state.ts): the ONE copy. */
  sessionIdMap: Map<string, string>;
  nativeHost: NativeSessionHost;
  stampProviderTypes(rows: SessionInfo[]): Promise<SessionInfo[]>;
  windowRegistry?: WindowRegistry;
  welcomeBackStore?: WelcomeBackStore;
  /** `sender` is the calling window (computer) or null (phone). Called synchronously: ownership must be
   *  claimed before its first await (tests/window-request-ownership.test.ts). */
  createSession(sender: { id: number; isDestroyed?: () => boolean } | null, opts: any): Promise<any>;
  destroySession(sessionId: string): Promise<boolean>;
  /** Will a resume with the switch left alone skip permissions? (resume-mode-sources.ts) */
  resumeSkip(sessionId: string, projectPath: string): Promise<boolean | null>;
  /** `windowId`: flow control needs to know WHICH terminal is ready. */
  signalTerminalReady(sessionId: string, windowId?: number): void;
  /** A window finished drawing `chars` characters of this session's output. */
  ackTerminalOutput(sessionId: string, windowId: number | undefined, chars: number): void;
  /** A window cut its hidden-window backlog and asks the program to repaint once. */
  requestTerminalRepaint(sessionId: string, windowId?: number): void;
  /** One page of a conversation's history, for a window or a phone. */
  transcriptPage(req: TranscriptPageRequest): Promise<TranscriptPageResult>;
  /** The phantom-record gate: may a write reach the conversation store for this id? */
  canWriteStoreRecord(sessionId: string): boolean;
  /** The id a chat's record is saved under; null when it ended before it had one (nothing may be written). */
  storeIdOf(sessionId: string): string | null;
  /** The one way a session-scoped push leaves the core: the session's windows, every phone, and its record. */
  publish: Publish;
  /** The computer's reading of a Claude Code session's live facts. */
  liveFacts?: SessionLiveFacts;
  /** The computer's own copy of each Claude Code terminal: told what is typed and the terminal's size. */
  screens?: SessionScreens;
  limitResume?: LimitResume;
  /** Give one window the last status payload (plan limits, updates, announcements): its page has just loaded. */
  handStatusTo?(windowId: number): void;
  naming: {
    get(): Promise<unknown>;
    set(value: unknown): Promise<unknown>;
    title(sessionId: string, fallback: string): Promise<unknown>;
    rename(sessionId: string, title: string): Promise<unknown>;
  };
}

let boundOps: SessionOps | null = null;
// The phone's socket opens before the ops are bound, so an early call waits for the bind.
const BOOT_WAIT_MS = 15_000;
let bindWaiters: Array<() => void> = [];
/** Called once by registerIpcHandlers (null unbinds, for tests). */
export function bindSessionOps(next: SessionOps | null): void {
  boundOps = next;
  if (next) { const waiting = bindWaiters; bindWaiters = []; for (const wake of waiting) wake(); }
}
function untilBound(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      bindWaiters = bindWaiters.filter((w) => w !== wake);
      reject(new Error('Sessions are not ready yet. Try again.'));
    }, BOOT_WAIT_MS);
    timer.unref?.();
    const wake = () => { clearTimeout(timer); resolve(); };
    bindWaiters.push(wake);
  });
}
/** The bound ops for a handler outside this file that needs them (engine:run-in-terminal): waits for the bind
 *  like a session entry does, and refuses to run for a phone that has gone. */
export async function sessionOpsWhenReady(ctx: { isConnected?(): boolean }): Promise<SessionOps> {
  if (!boundOps) await untilBound();
  if (ctx.isConnected && !ctx.isConnected()) throw new Error('The phone that asked has disconnected.');
  return boundOps!;
}
function ops(): SessionOps {
  if (!boundOps) throw new Error('Sessions are not ready yet. Try again.');
  return boundOps;
}

// Concurrent browses with the same exclusions share one scan.
const browseOnce = shareInFlight<Awaited<ReturnType<typeof listPastSessions>>>();

/**
 * The chat's close (session:destroy), from a window, a phone or a paired device. Destin: "closing a conversation should move it out of active sessions on every device".
 * WHY it travels ONLY with `userClose`: session:destroy is also how the app ends a chat's old copy for a MOVE and for "Continue here", and how a start that was abandoned is cleaned up. Those are plain local
 * teardowns and must never tell another device anything (they would kill the chat that just started elsewhere). Only the person's own close actions (tab X, the session dropdown, the buddy's X, a phone's close) pass
 * `userClose: true`. Quitting, sleeping, a crash or a restart never come through here at all.
 * WHY the mark names the OPEN it closes (`instance`): a device ends a chat only if its running open is the one named, so a close can never end a newer open, however late it arrives.
 * A failed note is logged, never a failed close: the tab closes either way. A close whose open is not known travels nowhere (when in doubt, leave the chat open).
 */
async function closeSession(sessionId: string, userClose: boolean, only?: 'view' | 'running'): Promise<boolean> {
  const ui = userClose ? activeMeshUi() : null;
  // WHY (a built-in chat keeps one id on every device): ending the view of a chat must never end the chat running here, and the reverse. `only: 'running'` does not see a view at all; a view that is already gone leaves nothing to end.
  if (only === 'view' && !remoteChats()?.owns(sessionId)) return true;
  const w = only === 'running' ? null : remoteChats();
  // WHY read before the teardown: the chat id and open of a live session are only known while it lives.
  const watched = w?.owns(sessionId) ?? false;
  const watchedVersion = watched ? w!.versionOf(sessionId) : null;
  const chat = !ui ? null : watchedVersion ? ui.chatOfVersion(watchedVersion) : meshHost()?.chatIdForSession(sessionId) ?? null;
  const instance = !ui ? null : watched ? w!.instanceOf(sessionId) : meshHost()?.instanceOf?.(sessionId) ?? null;
  const said = watched ? w!.saidOf?.(sessionId) : undefined;   // (read before the view is closed)
  // WHY (review): a watch tab whose open is not known would close without telling anyone, and the chat would stay open on the device running it. The running device is asked to close its current open itself.
  if (watched && ui && chat && !instance) {
    const r = await w!.call(sessionId, 'mesh:close-chat', {});
    log('INFO', 'Mesh', `close asked of the device running the chat (open not known here): ${r.ok ? 'done' : `not done (${r.reason})`}`);
    if (!r.ok) reportFailure({ what: 'close the chat on the device running it (this tab is closed; the chat may still be open there)', cause: r.reason, where: 'mesh.chat-closed' });
  }
  // WHY every close and not only the person's: this is the only door that closes a moved chat's leftover tab (the hand-over itself ends sessions without it), and its pending open must stop with it
  if (!(only === 'running' && remoteChats()?.owns(sessionId))) activeMeshUi()?.tabClosed?.(sessionId);
  // Before the teardown: a tab's own conversation is known only while it is open.
  if (userClose) {
    ops().welcomeBackStore?.closed(sessionId);
    if (watched && chat) ops().welcomeBackStore?.forget([chat.slice(chat.indexOf(':') + 1)]);
  }
  const ending = watched ? (w!.close(sessionId), Promise.resolve(true)) : ops().destroySession(sessionId);
  // WHY noted now and not after the program has ended: a move under way for this chat must find the close before it decides anything, and a program can be slow to end.
  const told = ui && chat && instance ? ui.userClosedChat(chat, instance, said).catch((cause) => reportFailure({ what: 'tell the other devices this chat was closed', cause, where: 'mesh.chat-closed' })) : null;
  const closed = await ending;
  // a chat whose program had already ended has no exit left to say it: a watching device drops its tab too
  if (userClose && !watched) notifyAfterExit(sessionId, { type: IPC.SESSION_DESTROYED, payload: { sessionId, exitCode: 0 } });
  // WHY a line for every decision (a close that never reached the other device left no trace): ids are cut short, no chat text.
  log('INFO', 'Mesh', `close requested: travels=${userClose && !!ui}, chat known=${!!chat}, open known=${!!instance}, closed here=${closed}`);
  await told;
  return closed;
}

/**
 * The Mesh's id for a chat this device is changing something on, or null when the Mesh does not know it. WHY three sources, in order: a chat this window only WATCHES is named by the version it watches; a live chat by its session;
 * a SAVED chat (the Resume list) only by its own id, so the Mesh is asked whether it knows that id (a rename or note must never invent a chat). Shared by every change that is mirrored.
 */
async function meshChatFor(sessionId: string): Promise<string | null> {
  const ui = activeMeshUi(); if (!ui) return null;
  const w = remoteChats();
  let chat = (w?.owns(sessionId) ? ui.chatOfVersion(w.versionOf(sessionId) ?? '') : null) ?? meshHost()?.chatIdForSession(sessionId) ?? null;
  if (!chat) {
    const id = ops().sessionIdMap.get(sessionId) || sessionId;
    // WHY through the alias (2026-12-19): a chat placed beside an older file runs under a fresh id; the chat is the one the placed file names
    const candidate = ui.chatKeyFor(meshKindOf(await sessionProviderFor(id)), id);
    // benign: if the Mesh cannot say whether it knows the chat, the change stays on this device exactly as before this check existed
    chat = (await ui.knowsChat(candidate).catch(() => false)) ? candidate : null;
  }
  return chat;
}

/**
 * The ids a per-chat setting (effort, Fast mode: chat-modes.ts) is kept under, for a window's tab id: the conversation id (what this device stores it under), the Mesh's id for the chat (null: the Mesh does not know it), and whether the chat
 * runs on ANOTHER device (this window only watches it; then the Mesh's copy is the only record here).
 */
export async function chatKeysFor(sessionId: string): Promise<{ conversationId: string; meshChat: string | null; watched: boolean }> {
  const watched = remoteChats()?.owns(sessionId) === true;
  const meshChat = await meshChatFor(sessionId);
  // WHY the chat's own id when the Mesh names one (2026-12-19): a placed chat runs under a fresh session id, but its effort and Fast mode are kept, and sent to the other devices, under the chat's id
  const own = meshChat?.startsWith('claude-code:') ? meshChat.slice('claude-code:'.length) : null;
  return { conversationId: watched ? sessionId : (own ?? (ops().sessionIdMap.get(sessionId) || sessionId)), meshChat, watched };
}

/**
 * Destin, watching deck W-13, 2026-12-07: full parity. When this device's chat is renamed, flagged or tagged, whether by ANOTHER DEVICE (a peer call) or at this device's own screen, the change is also written to the Mesh's
 * control log, so every device's chat list shows it (the Resume list reads a chat's title from there). WHY both: a rename on the device a chat runs on must show on the others, not only one made from a watching device. A chat the
 * Mesh does not know (mesh off, a past chat with no live session) is skipped. Returns a failure to hand back (the store write is already done, so say so loudly), or null.
 */
async function mirrorToControlLog(ctx: { peer?: boolean }, sessionId: string, what: { rename: string } | { flag: string; on: boolean } | { setting: { field: string; value: string } }): Promise<{ ok: false; error: string } | null> {
  const ui = activeMeshUi(); if (!ui) return null;
  // WHY (2026-12-17, renames and flags of a chat that is not running on this device never travelled): the Resume list passes the SAVED chat's own id, which has no live session, so the live lookup alone answered
  // "not a chat the Mesh knows" and the change stayed on this device. See meshChatFor.
  const chat = await meshChatFor(sessionId);
  if (!chat) return null;
  try {
    if ('rename' in what) await ui.renameChat(chat, what.rename); else if ('flag' in what) await ui.flagChat(chat, what.flag, what.on); else await ui.setSetting(chat, what.setting.field, what.setting.value);
    return null;
  } catch (cause) {
    reportFailure({ what: 'tell the other devices about a change made from one of them', cause, where: 'mesh.chat-meta' });
    return { ok: false, error: ctx.peer === true ? 'The change was saved on the device running this chat, but the other devices were not told. Try again.' : 'The change was saved here, but the other devices were not told. Try again.' };
  }
}

/** Provider bucket to READ a resolved session's meta from. 'native' when the host recognizes the id
 *  (live now, or a persisted ~/.youcoded/sessions file); otherwise probe the store's native bucket — a
 *  store-only native browse row (record synced, transcript not local yet) is still native. A null store
 *  (boot window) falls back to 'claude'. WRITES do NOT use this: they pass isNativeSessionId straight to
 *  noteFlagChanged / noteSessionNote, which defer the probe to flush time. */
export async function sessionProviderFor(resolved: string): Promise<SessionProvider> {
  if (ops().nativeHost.isNativeSessionId(resolved)) return 'native';
  // WHY a live check first: an open Antigravity chat's desktop id IS its record id, and its record may not be written yet (first turn still streaming).
  if (ops().sessionManager.getSession(resolved)?.provider === 'antigravity') return 'antigravity';
  const store = getConversationStore();
  if (!store) return 'claude'; // boot window: the documented fallback above, Claude's bucket is the unprobed one
  // WHY every store-owned bucket is probed: a stored Antigravity row must not be read as Claude's.
  for (const bucket of ['native', 'antigravity'] as const) {
    try { if (await store.get(bucket, resolved)) return bucket; } catch { /* benign: an unreadable bucket just means this record is not there; the probe moves on and 'claude' stays the documented last answer */ }
  }
  return 'claude';
}

/** `<audience key>:<session id>` for each phone just sent a session's terminal alone, so its ordinary open leaves it out (session:open). */
const ptyCutServed = new Set<string>();
const SAVE_REFUSED = 'Could not save — conversation storage is not available on this device.';
/** A failed write keeps its own reason; "not available" is only for no store at all. */
const notSaved = (res: { error?: string }) => ({ ok: false as const, error: res.error ? `Could not save: ${res.error}` : SAVE_REFUSED });

/** After a meta write: tell the owning window and every phone, and refresh the search index. */
function announceMeta(resolved: string, change: Record<string, unknown>): void {
  // everyPhone: `resolved` is the CLAUDE id, which no phone watches, so per-session delivery
  // would reach nobody.
  ops().publish(resolved, IPC.SESSION_META_CHANGED, { sessionId: resolved, ...change }, { windowArgs: [resolved, change], everyPhone: true });
  emitConversationMetaChanged();
  // WHY: a device watching this chat does not hear the window event above; tell the mesh so it can say "read it again" to them.
  notifyHostMeta(resolved);
}

/** The transcript for a conversation id: the folder hint first (scroll-up pages often), else a scan.
 *  The caller must have checked `sessionId` against SAFE_ID_RE. Slug '' when not found. */
export async function findTranscriptSlug(sessionId: string, slugHint: unknown): Promise<{ slug: string; projectsDir: string }> {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  const exists = (slug: string) => fs.promises.access(path.join(projectsDir, slug, sessionId + '.jsonl')).then(() => true, () => false);
  const hint = typeof slugHint === 'string' && SAFE_ID_RE.test(slugHint) ? slugHint : '';
  if (hint && await exists(hint)) return { slug: hint, projectsDir };
  const slugs = await fs.promises.readdir(projectsDir).catch(() => [] as string[]);
  for (const slug of slugs) {
    // WHY skipped: an automation run's saved session is never a chat transcript (isAutomationSlug).
    if (slug !== hint && !isAutomationSlug(slug) && await exists(slug)) return { slug, projectsDir };
  }
  return { slug: '', projectsDir };
}

/** What only a native session's host knows, in the shape session-open.ts asks for (null for any other session). */
function nativeLiveFor(host: NativeSessionHost, sessionId: string): NativeLive | null {
  if (!host.isLive(sessionId)) return null;
  return {
    askEvents: () => host.pendingAskEventsFor(sessionId),
    specialistRuns: () => host.specialistRunsFor(sessionId),
    shellRuns: () => host.shellRunsForAsync(sessionId),
    usageProgress: () => host.currentUsageProgressFor(sessionId),
    sessionContext: () => host.sessionContextFor(sessionId),
    idle: () => host.isIdle(sessionId),
    queue: () => host.queuedMessagesFor(sessionId),
    permissionMode: () => host.getPermissionMode(sessionId),
  };
}

/** A control request this device understands (anything else is refused by the handler). */
function isControl(payload: unknown): payload is { sessionId: string; request: ClaudeControlRequest } {
  const { sessionId, request } = (payload ?? {}) as { sessionId?: unknown; request?: unknown };
  return typeof sessionId === 'string' && !!sessionId && sessionId.length <= 128 && isClaudeControlRequest(request)
    && (request.kind !== 'send-text' || isSendId(request.sendId));
}

/** Also used for late mod receipts after an invoke timed out; these updates are idempotent. */
export function recordClaudeControlResult(records: Pick<SessionRecords, 'noteSend' | 'noteSendRefused'> | undefined, sessionId: string, request: ClaudeControlRequest, result: ClaudeControlResult, mayClearRefusal = true): void {
  if (!records || request.kind !== 'send-text') return;
  // A control send-text bypasses `session:input`, so it counts the milestone here.
  if (result.status === 'accepted') { records.noteSend(sessionId, request.sendId); noteMilestone('first_message'); }
  else if (mayClearRefusal && (result.status === 'rejected' || result.status === 'unavailable')) records.noteSendRefused(sessionId, request.sendId);
}

/**
 * True when the chat that PRODUCED a path is one ANOTHER device runs. WHY by origin (Destin, watching deck W-13: "a chat another device runs must never read, or act on, this device's files"): a path in a watched chat names a file on the OTHER
 * device; opening the same path here would open a different file that happens to share it. The first version asked "is the asking window showing a watched chat", which also refused Settings, project and download actions in that window with a
 * false "on another device". Now each open/reveal request carries the chat it came from (renderer chat-shell.ts); a request with no chat origin is never refused here.
 */
export function isWatchedOrigin(originSessionId: unknown): boolean {
  return typeof originSessionId === 'string' && originSessionId.length > 0 && !!remoteChats()?.owns(originSessionId);
}

const sessionEntries: MainChannelDef[] = [
  // ── Lifecycle ────────────────────────────────────────────────────────────────
  defineChannel({
    name: IPC.SESSION_CREATE, kind: 'handle',
    // Called synchronously, no await before it: the window must claim the session before the first await.
    handler: (opts, ctx) => {
      if (!boundOps) throw new Error('Session opening is not ready. Try again.');
      // The folder list orders by last use: only a new session the person starts counts (not a resume),
      // and only once it exists, so a failed start moves no folder.
      const started = boundOps.createSession(ctx.sender ?? null, opts);
      // A plain terminal has no assistant, so it does not show setup worked.
      void Promise.resolve(started).then((info: any) => { if (info && typeof info.id === 'string' && info.id && info.provider !== 'shell') noteMilestone('setup_ready'); }, () => {});
      if (typeof opts?.cwd === 'string' && opts.cwd && !opts.resumeSessionId) {
        const cwd = opts.cwd;
        void Promise.resolve(started).then((info: any) => { if (info && typeof info.id === 'string' && info.id) noteFolderUsed(cwd); }, () => {});
      }
      return started;
    },
    // A phone may not open a shell with its own folder or initialCommand through this payload.
    // That the app never runs a command for anyone is enforced by prepareRunInTerminal.
    // WHY the mesh fields too: `talkOnly`, `meshStart` and `contextNote` change what the assistant may do and are set only by the Mesh's own start; a phone's payload never carries them.
    remoteGuard: (opts) => (opts?.provider === 'shell'
      ? { ok: false, error: 'A terminal session can only be opened from the app itself.' }
      : (opts?.talkOnly !== undefined || opts?.meshStart !== undefined || opts?.contextNote !== undefined)
        ? { ok: false, error: 'This kind of start can only be made by the app itself.' }
        : undefined),
    // A phone's failed start answers the request instead of leaving it to time out.
    remoteOnError: (error) => ({ ok: false, error: error instanceof Error ? error.message : 'Could not open this conversation.' }),
  }),
  defineChannel({ name: IPC.SESSION_DESTROY, kind: 'handle', handler: ({ sessionId, userClose, only }) => closeSession(sessionId, userClose === true, only) }),
  defineChannel({
    name: IPC.SESSION_LIST, kind: 'handle',
    // Two providers can list the same model id, so each native session is stamped with its provider type.
    handler: async (_p, ctx) => {
      const all = await ops().stampProviderTypes(ops().sessionManager.listSessions());
      const registry = ops().windowRegistry;
      // A page asks for the list once it listens, so this is a window's "I have just loaded".
      if (ctx.door === 'desktop' && ctx.windowId !== undefined) ops().handStatusTo?.(ctx.windowId);
      // A phone has no window: it sees every session. A window sees its own; a session with no owner yet
      // (started from a phone) belongs to the primary window.
      if (ctx.door === 'remote') return ctx.peer === true ? all : [...all, ...(remoteChats()?.infosFor(PHONE_VIEW) ?? [])];
      if (!registry) return all;
      const callerId = ctx.windowId;
      const primaryId = registry.getLeaderId();
      const own = all.filter((s) => {
        const owner = registry.getOwner(s.id);
        if (owner == null) return callerId === primaryId;
        return owner === callerId;
      });
      // chats this window shows but another device runs (mesh-remote-chats.ts): none unless something opened one
      return [...own, ...(remoteChats()?.infosFor(callerId) ?? [])];
    },
  }),
  // What each window is showing, cached to tell phones. A phone must never write it.
  defineChannel({
    name: IPC.SESSION_SELECTED, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId }, ctx) => { if (ctx.windowId != null) ops().windowRegistry?.setSelectedSession(ctx.windowId, typeof sessionId === 'string' ? sessionId : null); },
  }),
  // Switching is client-side state; this exists so the request is answered on every bridge.
  defineChannel({ name: IPC.SESSION_SWITCH, kind: 'handle', handler: () => ({ ok: true as const }) }),

  // WHY a separate channel: terminal keys and plan/menu answers must never be inferred as chat controls.
  defineChannel({
    name: IPC.SESSION_CLAUDE_CONTROL, kind: 'handle', peerAllowed: true, scope: 'session',
    personSaid: (p) => p?.request?.kind === 'send-text' || p?.request?.kind === 'command',
    // typed text and stop go to the device running a watched chat (an unsupported request falls through to the refusal below)
    watched: (p) => (isControl(p) ? ifWatched(p.sessionId, (w, id) => w.control(id, p.request)) : undefined),
    // A moving chat takes no NEW message (mesh/move-chat.ts hold): every kind, so /compact, /clear and a model change are held too; Stop is never held.
    holdWhileMoving: { when: (p) => isControl(p) && p.request.kind !== 'stop', answer: (to) => ({ status: 'rejected' as const, message: movingWords(to) }) },
    handler: async (payload, ctx): Promise<ClaudeControlResult> => {
      if (!isControl(payload)) return { status: 'rejected', message: 'This Claude control request is not supported.' };
      const { sessionId, request } = payload;
      // WHY: old remote bundles may still request mods Stop. Prove no dispatch so their existing Escape fallback is safe.
      if (request.kind === 'stop') return { status: 'unavailable' };
      const o = ops(); const records = ctx.runtime?.records;
      const newSize = request.kind === 'command' && request.command === 'autocompact' ? Number(request.args) : null;
      // WHY refused here and not queued: Claude Code would hold the command until the reply ends, with nothing on screen saying so.
      if (newSize !== null && (records?.facts(sessionId)?.working || o.liveFacts?.isCompacting(sessionId))) return { status: 'rejected', message: AUTO_COMPACT_BUSY };
      // WHY: rejecting a conflicting reuse of an ID must not erase the original operation's uncertainty.
      const newPending = request.kind === 'send-text' ? records?.noteSendPending(sessionId, request.sendId) : false;
      if (request.kind === 'send-text') o.limitResume?.noteTyped(sessionId);
      if (request.kind === 'command' && o.sessionManager.isControlReady(sessionId)) o.liveFacts?.directCommandStarted(sessionId, request);
      let result: ClaudeControlResult;
      try { result = await o.sessionManager.control(sessionId, request); }
      catch { result = { status: 'unknown', message: 'Claude did not confirm this action. Check the conversation before trying again.' }; }
      recordClaudeControlResult(records, sessionId, request, result, newPending === true);
      // WHY (live: Stop, then /compact): Claude Code refuses helper commands until the person types something. The refusal is
      // definite, so at an idle, empty message box the host types the person's own command right here (the same write, and the same
      // notes, as a typed line from the screen); anywhere else the loud refusal stands. (/clear does the same in the queue.)
      const s = o.screens;
      const bridge = o.sessionManager.claudeBridgeForQueues?.();
      const typeLine = (line: string): boolean => {
        if (!o.sessionManager.sendInput(sessionId, line)) return false;
        o.liveFacts?.noteInput(sessionId, line); s?.noteInput(sessionId, line);
        return true;
      };
      const answer = await answerAfterStoppedRefusal(request, result, s && records && bridge ? { waitMessageBox: (id, d) => s.waitForQueueInputSafe(id, d), boxDraft: id => s.boxDraft(id), working: id => records.facts(id)?.working === true, turnActive: id => bridge.turnActive(id) } : undefined, sessionId, typeLine);
      // WHY the live-facts side hears the ANSWER, not the raw refusal: the refusal alone ended the pending compaction as failed
      // ("Compaction may have failed" drawn above the real "Conversation compacted"). Typed instead, it stays pending under the
      // typed line, which ends it by its own summary, or once as failed if no proof ever comes.
      o.liveFacts?.directCommandFinished(sessionId, request, answer);
      if (newSize !== null && answer.status === 'accepted') autoCompactSizes.noteSet(sessionId, newSize);
      return answer;
    },
  }),

  // ── Terminal traffic (fire-and-forget) ───────────────────────────────────────
  // These run at typing speed: keep them free of promise hops and disk reads.
  // Older screens still send `notice`; it is ignored.
  defineChannel({
    name: IPC.SESSION_INPUT, kind: 'on',
    personSaid: (p) => isSubmittedLine(p.text),
    // M7: typing into the terminal of a chat that is being moved away is held too (it would feed the session that is about to end). A lone Escape or Ctrl-C still goes through; there is nowhere to show a message, so the keys are simply not sent.
    holdWhileMoving: { when: (p) => typeof p.text === 'string' && /[^\x00-\x1f]|\r|\n/.test(p.text), answer: () => undefined },
    handler: ({ sessionId, text, sendId }, ctx) => {
      const o = ops();
      const deliver = () => {
        // Only a write that reached the terminal is a fact worth announcing (a refused one changed nothing).
        if (!o.sessionManager.sendInput(sessionId, text)) return;
        o.liveFacts?.noteInput(sessionId, text);
        // WHY (two-computer test: after Auto -> Normal on the running device, a watching device kept saying AUTO MODE for good): Claude Code draws no footer for its plain mode, so nothing ever told this device's own record
        // that the mode had changed, and that record is what the status push sends to watchers. A Shift+Tab typed here is read off the screen once it settles, exactly as a step asked for by a watcher already is (peer-actions.ts).
        if (text === '\x1b[Z') {
          const screens = o.screens;
          o.liveFacts?.noteModeStepped(sessionId, () => (!screens || screens.queueInputBlock(sessionId) !== null ? { covered: true, screen: null } : { covered: false, screen: screens.visibleScreen(sessionId) }));
        }
        if (isSubmittedLine(text)) { noteMilestone('first_message'); ctx.runtime?.records?.noteInputTaken?.(sessionId); /* WHY (run 19): taken but not yet a user line: a move must wait for it */ }
        o.screens?.noteInput(sessionId, text);
        o.limitResume?.noteInput(sessionId, text);
        // Recorded so a phone that lost its connection can learn the send arrived.
        if (sendId !== undefined) ctx.runtime?.records.noteSend(sessionId, sendId);
      };
      // Held while a workflow is being stopped by keystrokes (terminal-input-hold.ts).
      if (!terminalInputHold.offer(sessionId, deliver)) deliver();
    },
  }),
  defineChannel({ name: IPC.SESSION_RESIZE, kind: 'on', handler: ({ sessionId, cols, rows }, ctx) => { if (ctx.remote) ctx.remote.terminal.resize(sessionId, cols, rows); else ops().sessionManager.resizeSession(sessionId, cols, rows); /* the computer's screen copy follows the PTY worker's size report (pty-size), not this request */ } }),
  // The renderer says its terminal is mounted; main then releases the output it buffered. A phone needs no
  // such gate (it replays the PTY buffer on connect), so the message is dropped silently.
  defineChannel({
    name: IPC.TERMINAL_READY, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId }, ctx) => { ops().signalTerminalReady(sessionId, ctx.sender?.id); },
  }),
  // Flow control. desktopOnly: only a desktop window's own terminal may release the brake, so a
  // slow phone can never stall the computer's program.
  defineChannel({
    name: IPC.TERMINAL_ACK, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId, chars }, ctx) => { ops().ackTerminalOutput(sessionId, ctx.sender?.id, chars); },
  }),
  // A hidden window's backlog was cut: ask the program to repaint once. Same window-only rule (a phone must not resize the desktop's terminal).
  defineChannel({
    name: IPC.TERMINAL_REPAINT, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId }, ctx) => { ops().requestTerminalRepaint(sessionId, ctx.sender?.id); },
  }),
  // Desktop only: a visitor's screen is not somebody at the computer.
  defineChannel({
    name: IPC.TERMINAL_LOOKED, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId }) => { ops().sessionManager.terminalLooked(sessionId); },
  }),
  // WHY a channel: the window's console never reaches desktop.log. Only a known reason is written, never message text.
  defineChannel({
    name: IPC.NOTE_SEND_REFUSED, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId, reason }) => { if ((SEND_REFUSALS as readonly string[]).includes(reason)) log('INFO', 'Send', 'Send refused', { sessionId: String(sessionId).slice(0, 64), reason }); },
  }),
  // One device at a time answers a menu: the same lock the computer's windows use.
  defineChannel({ name: IPC.SESSION_MENU_LOCK, kind: 'handle', handler: ({ sessionId, holder, action }) => menuAnswerLock.handle(sessionId, holder, action) }),

  // ── Browsing and history ─────────────────────────────────────────────────────
  defineChannel({
    name: IPC.SESSION_RESUME_MODE, kind: 'handle',
    // WHY checked here: a phone's payload reaches this; the id is used in a file name.
    handler: async (req, ctx) => ({
      skipPermissions: typeof req?.sessionId === 'string' && SAFE_ID_RE.test(req.sessionId) && typeof req.projectPath === 'string'
        ? await (await sessionOpsWhenReady(ctx)).resumeSkip(req.sessionId, req.projectPath) : null,
    }),
  }),
  defineChannel({
    name: IPC.SESSION_BROWSE, kind: 'handle',
    handler: (payload, ctx) => {
      const { sessionIdMap, sessionManager, nativeHost } = ops();
      // The Resume list leaves out open conversations. The id map is a cache, so only mappings whose
      // session still exists count, or a closed session stays hidden.
      const activeIds = new Set<string>();
      for (const [desktopId, claudeId] of sessionIdMap.entries()) {
        if (sessionManager.getSession(desktopId)) activeIds.add(claudeId);
      }
      // Antigravity and native: the desktop id IS the conversation id.
      for (const live of sessionManager.listSessions()) if (live.provider === 'antigravity') activeIds.add(live.id);
      // A native session enters the map only after its start finishes, so read the live list.
      // Test `provider`, not isNativeSessionId: that scans the sessions folder synchronously.
      for (const live of sessionManager.listSessions()) {
        if (live.provider === 'native') activeIds.add(live.id);
      }
      // includeOpen (a page's chat list, a Resume search): everything, with open chats marked `open` here because only
      // the app maps transcripts to tabs. New row objects: the in-flight answer is shared.
      if (payload?.includeOpen === true) {
        // Conversation id to the open chat showing it; native and Antigravity use one id for both.
        const tabOf = new Map<string, string>();
        for (const [desktopId, claudeId] of sessionIdMap.entries()) if (sessionManager.getSession(desktopId)) tabOf.set(claudeId, desktopId);
        return withMeshChats(browseOnce(`all:${[...activeIds].sort().join(',')}`, async () => {
          const nativeEntries = await nativeHost.listAsync();
          const rows = await listPastSessions(undefined, nativeEntries, undefined, await ctx.runtime?.agy.listSaved());
          return rows.map((r) => (activeIds.has(r.sessionId) ? { ...r, open: true, openSessionId: tabOf.get(r.sessionId) ?? r.sessionId } : r));
        }), activeIds, isVisit(ctx));
      }
      return withMeshChats(browseOnce([...activeIds].sort().join(','), async () => {
        perfMark('bg:browse:native-list:start');
        const nativeEntries = await nativeHost.listAsync();
        perfMark('bg:browse:native-list:done', { native: nativeEntries.length });
        return listPastSessions(activeIds, nativeEntries, undefined, await ctx.runtime?.agy.listSaved());
      }), activeIds, isVisit(ctx));
    },
  }),
  // Paged history: a page depends on the session, not on who asks.
  defineChannel({
    name: IPC.TRANSCRIPT_PAGE, kind: 'handle',
    handler: (req) => ops().transcriptPage(req),
  }),
  // The ONE way a screen is filled (session-open.ts). This screen's pushes are held until the answer
  // is sent (audience-fill.ts), so answer and live stream never overlap or gap.
  defineChannel({
    name: IPC.SESSION_OPEN, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async (req, ctx) => {
      if (typeof req?.sessionId === 'string') ctx.remote?.terminal.opened(req.sessionId);
      // A chat this window only WATCHES (it runs on another device, mesh-remote-chats.ts): answered from the mesh proxy's fill, with the same hold the local path uses below so the
      // answer and the live stream never overlap. A window or a phone shows one; a paired device asking is told the chat is not here.
      const watched = remoteChats();
      const watchedId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      if (watched && watchedId && watched.owns(watchedId) && ctx.runtime) {
        const rt = ctx.runtime; const sessionId = watchedId;
        const view = ctx.door === 'desktop'
          ? (ctx.windowId !== undefined ? { key: `w${ctx.windowId}`, id: ctx.windowId } : null)
          : (ctx.peer !== true && ctx.audienceId !== undefined ? { key: `s${ctx.audienceId}`, id: PHONE_VIEW } : null);
        if (!view) return { ok: false as const, error: 'That conversation is not open on this computer.', gone: true };
        const key = view.key;
        rt.fills.begin(key, sessionId, { reset: true });
        const answer = watched.open(sessionId, view.id);
        if (ctx.door !== 'desktop' && ctx.audienceId !== undefined) watched.visitOpened(sessionId, ctx.audienceId);
        if (ctx.afterReply) ctx.afterReply(() => rt.fills.release(key, sessionId));
        else rt.fills.release(key, sessionId);
        return answer;
      }
      const o = ops();
      const rt = ctx.runtime;
      if (!rt) return { ok: false as const, error: 'The computer is still starting. Try again.' };
      // WHO is asking: a window (webContents id) or a phone (its id in the window registry). The key is how holds are named.
      const audience = ctx.door === 'desktop'
        ? (ctx.windowId !== undefined ? { key: `w${ctx.windowId}`, id: ctx.windowId, socket: false } : null)
        : (ctx.audienceId !== undefined ? { key: `s${ctx.audienceId}`, id: ctx.audienceId, socket: true } : null);
      const sessionId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      // The terminal alone, so a phone's does not wait for the chat page. Subscribe and cut in one
      // synchronous step so later frames continue exactly; the ordinary open still follows.
      if (req?.ptyOnly === true && audience?.socket && sessionId) {
        const reply = openPtyOnly({ knows: (id) => !!o.sessionManager.getSession(id), records: rt.records }, req);
        if (reply.ok) {
          o.windowRegistry?.subscribePty(sessionId, audience.id);
          ptyCutServed.add(`${audience.key}:${sessionId}`);
          // Bounded: a dropped connection never sends the open that removes its entry.
          if (ptyCutServed.size > 256) ptyCutServed.delete(ptyCutServed.values().next().value as string);
        }
        return reply as unknown as Awaited<ReturnType<typeof openSession>>;   // same channel, its own small shape (PtyOnlyReply)
      }
      // The terminal (up to 4 M characters) just went to this phone alone, so leave it out here.
      // An older page that never asks for it alone still gets it.
      if (audience?.socket && sessionId && ptyCutServed.delete(`${audience.key}:${sessionId}`) && req?.pty) req = { ...req, pty: undefined };
      if (audience && sessionId) {
        rt.fills.begin(audience.key, sessionId, { reset: true });
        // A phone gets pushes once it opens. Subscribe BEFORE the head is sampled so nothing is missed.
        if (audience.socket) o.windowRegistry?.subscribe(sessionId, audience.id);
      }
      let reply;
      try {
        reply = await openSession({
          records: rt.records,
          knows: (id) => !!o.sessionManager.getSession(id),
          page: (r) => o.transcriptPage({ sessionId: r.sessionId, beforeCursor: null, claudeSessionId: r.claudeSessionId, projectSlug: r.projectSlug, toEnd: true }),
          native: (id) => nativeLiveFor(rt.nativeHost as NativeSessionHost, id),
          persistedShellRuns: async (id) => {
            const info = o.sessionManager.getSession(id);
            return info?.provider === 'native' && info.cwd ? (rt.nativeHost as NativeSessionHost | undefined)?.persistedShellRunsFor(id, info.cwd) ?? [] : [];
          },
        }, req, { remote: ctx.door === 'remote' });
      } catch (err) {
        if (audience && sessionId) rt.fills.release(audience.key, sessionId);
        throw err;
      }
      // The answer is sent by the door when this returns; the held pushes follow it, in order.
      if (audience && sessionId) {
        if (ctx.afterReply) ctx.afterReply(() => rt.fills.release(audience.key, sessionId));
        else rt.fills.release(audience.key, sessionId);
      }
      return reply;
    },
  }),

  // Ends a phone's watch of one session until it opens it again. A no-op for a window: its audience
  // is ownership and the buddy's subscriptions, managed elsewhere.
  defineChannel({
    name: IPC.SESSION_UNWATCH, kind: 'handle',
    handler: async (req, ctx) => {
      const sessionId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      if (ctx.door !== 'desktop' && ctx.audienceId !== undefined && sessionId) {
        ops().windowRegistry?.unsubscribe(sessionId, ctx.audienceId);
        remoteChats()?.visitClosed(sessionId, ctx.audienceId);
        ctx.remote?.terminal.closed(sessionId);
        // An open still in flight must not deliver its held pushes to a screen that has just said it no longer wants them.
        ctx.runtime?.fills.cancel(`s${ctx.audienceId}`, sessionId);
      }
      return { ok: true as const };
    },
  }),

  // "Did the computer get my message?", asked after a lost connection. Read-only.
  defineChannel({
    name: IPC.SESSION_SEND_OUTCOMES, kind: 'handle', peerAllowed: true, scope: 'session',
    // the device running a watched chat holds the record of what it received
    watched: (p) => ifWatched(p?.sessionId, (w, id) => w.sendOutcomes(id, (Array.isArray(p.ids) ? p.ids : []).slice(0, SEND_OUTCOMES_MAX_IDS).filter(isSendId), typeof p.epoch === 'string' ? p.epoch : undefined)),
    handler: (req, ctx) => {
      const sessionId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      const ids = (Array.isArray(req?.ids) ? req.ids : []).slice(0, SEND_OUTCOMES_MAX_IDS);
      if (!ctx.runtime || !sessionId) return { epoch: null, outcomes: Object.fromEntries(ids.filter(isSendId).map((i) => [i, 'unknown' as const])) };
      return ctx.runtime.records.sendOutcomes(sessionId, ids, req?.epoch);
    },
  }),

  // ── Flags, tags, notes ───────────────────────────────────────────────────────
  // Set a named flag (complete, priority, ...). Open to phones by decision.
  defineChannel({
    name: IPC.SESSION_SET_FLAG, kind: 'handle', peerAllowed: true, scope: 'session',
    // A watched chat is flagged by the device running it and nothing is written here (a record for another device's id would be a phantom). An unknown flag is refused by the handler.
    watched: (p, channel) => (SESSION_FLAG_NAMES.includes(p?.flag as SessionFlagName) ? forwarded<typeof p>(({ flag, value }) => ({ flag, value: !!value }), (r) => ({ ok: false as const, error: watchFailureText(r) }))(p, channel) : undefined),
    handler: async ({ sessionId, flag, value }, ctx) => {
      if (!SESSION_FLAG_NAMES.includes(flag as SessionFlagName)) return { ok: false as const, error: `unknown flag: ${flag}` };
      const { nativeHost } = ops();
      const resolved = ops().storeIdOf(sessionId);
      if (resolved === null) return { ok: false as const, error: SAVE_REFUSED };
      try {
        // Flags are STORE-ONLY. Phantom-record gate: only write when `resolved` is a CLAUDE id (the mapping
        // is known) or the id is not a live desktop session (Resume Browser rows pass claude ids for past
        // sessions). Without it, flagging a LIVE session before its SessionStart hook maps it would seed a
        // flag-only record keyed by the desktop UUID — synced to every device and never pruned.
        if (ops().canWriteStoreRecord(sessionId)) {
          const res = await noteFlagChanged(resolved, flag, !!value, nativeHost.isNativeSessionId(resolved));
          if (!res.ok) return notSaved(res);
        }
        announceMeta(resolved, { flag, value: !!value });
        return (await mirrorToControlLog(ctx, sessionId, { flag, on: !!value })) ?? { ok: true as const };
      } catch (e: any) { return { ok: false as const, error: e?.message || String(e) }; }
    },
  }),
  defineChannel({
    name: IPC.SESSION_SET_TAG, kind: 'handle', peerAllowed: true, scope: 'session',
    watched: (p, channel) => (typeof p?.tagId === 'string' && p.tagId.startsWith('tag_') ? forwarded<typeof p>(({ tagId, value }) => ({ tagId, value: !!value }), (r) => ({ ok: false as const, error: watchFailureText(r) }))(p, channel) : undefined),
    handler: async ({ sessionId, tagId, value }, ctx) => {
      if (typeof tagId !== 'string' || !tagId.startsWith('tag_')) return { ok: false as const, error: `invalid tag id: ${tagId}` };
      const { nativeHost } = ops();
      const resolved = ops().storeIdOf(sessionId);
      if (resolved === null) return { ok: false as const, error: SAVE_REFUSED };
      const key = tagFlagKey(tagId);
      try {
        // Same phantom-record gate as set-flag. Tags are stored as `tag:<id>` flags; the provider is derived,
        // not hardcoded, so the write lands in the bucket get-meta / browse read it back from.
        if (ops().canWriteStoreRecord(sessionId)) {
          const res = await noteFlagChanged(resolved, key, !!value, nativeHost.isNativeSessionId(resolved));
          if (!res.ok) return notSaved(res);
        }
        announceMeta(resolved, { flag: key, value: !!value });
        return (await mirrorToControlLog(ctx, sessionId, { flag: key, on: !!value })) ?? { ok: true as const };
      } catch (e: any) { return { ok: false as const, error: e?.message || String(e) }; }
    },
  }),
  defineChannel({
    name: IPC.SESSION_SET_NOTE, kind: 'handle', peerAllowed: true, scope: 'session',
    // WHY a note edited while the device running the chat is OFF is written to the Mesh directly (2026-12-18): it used to fail with "not reachable". The running device applies it from the Mesh when it is back. Only when the host is known to be away
    // (host-offline / connecting): a "no answer" may mean it WAS applied there, so that one still says so and nothing is written twice.
    watched: forwarded(({ note }: { sessionId: string; note: string }) => ({ note: String(note ?? '') }), async (r, { sessionId, note }) => {
      if ((r === 'host-offline' || r === 'connecting') && String(note ?? '').length <= 8000 && await meshChatFor(sessionId)) return (await mirrorToControlLog({}, sessionId, { setting: { field: 'note', value: String(note ?? '') } })) ?? { ok: true as const };
      return { ok: false as const, error: watchFailureText(r) };
    }),
    handler: async ({ sessionId, note }, ctx) => {
      const { nativeHost } = ops();
      const resolved = ops().storeIdOf(sessionId);
      if (resolved === null) return { ok: false as const, error: SAVE_REFUSED };
      const text = String(note ?? '');
      if (text.length > 8000) return { ok: false as const, error: 'note exceeds 8000 characters' };
      try {
        if (ops().canWriteStoreRecord(sessionId)) {
          const res = await noteSessionNote(resolved, text, nativeHost.isNativeSessionId(resolved));
          if (!res.ok) return notSaved(res);
        }
        announceMeta(resolved, { note: text });
        // WHY the note goes to the Mesh too (2026-12-18): notes used to travel only with the old Personal-folder sync, which the Mesh switch-over stops. A chat the Mesh does not know is skipped.
        return (await mirrorToControlLog({ peer: ctx.peer }, sessionId, { setting: { field: 'note', value: text } })) ?? { ok: true as const };
      } catch (e: any) { return { ok: false as const, error: e?.message || String(e) }; }
    },
  }),
  // A live or past session's applied tags + note (session:browse excludes live sessions, so the in-session
  // Chats that were open at quit and could not start at this launch.
  defineChannel({
    name: IPC.SESSION_REOPEN_LIST, kind: 'handle',
    handler: async () => {
      const store = ops().welcomeBackStore;
      if (!store) return [];
      const failed = await unopenedChats();
      const still = new Set(store.offerIds()); // one the person closed since is gone from the list
      return failed.filter((chat) => still.has(chat.id));
    },
  }),
  defineChannel({
    name: IPC.SESSION_FORGET_REOPEN, kind: 'handle',
    handler: async ({ ids }) => {
      const store = ops().welcomeBackStore;
      if (!store) return { ok: true };
      await store.ready;
      const closed = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
      // Closing a chat that did not reopen is a close like any other: every device hears it, or it starts again from there.
      // WHY not for one another computer is running (its folder is only there, say): that tab is a leftover here, and the close would end the chat over there.
      const ui = activeMeshUi();
      for (const e of ui ? await store.atLaunch() : []) {
        if (!e.instance || !closed.includes(e.conversationId)) continue;
        const kind = meshKindOf(e.provider);
        void (async () => {
          if (await ui!.chatElsewhere(kind, e.conversationId)) return;
          await ui!.userClosedChat(ui!.chatKeyFor(kind, e.conversationId) ?? `${kind}:${e.conversationId}`, e.instance!);
        })().catch((cause) => reportFailure({ what: 'tell the other devices this chat was closed', cause, where: 'mesh.chat-closed' }));
      }
      store.forget(closed);
      return { ok: true };
    },
  }),

  // tag chip reads here).
  defineChannel({
    name: IPC.SESSION_GET_META, kind: 'handle', peerAllowed: true, scope: 'session',
    // WHY: a watched chat has no record here; reading the local store showed pin / complete / tags as off. A failed ask is the existing "could not be read" answer (the editor greys out with the reason), never a quiet "off".
    watched: forwarded(() => ({}), (r) => ({ tags: [], note: '', supported: true, unreadable: watchFailureText(r) })),
    handler: async ({ sessionId }) => {
      const store = getConversationStore();
      const resolved = ops().storeIdOf(sessionId);
      if (resolved === null) return { tags: [], note: '', supported: false, unsupportedReason: "This session ended before anything was saved, so it can't be tagged." };
      // The writes above skip a terminal and still answer ok, so what was typed would be dropped without a word.
      if (ops().sessionManager.getSession(sessionId)?.provider === 'shell') return { tags: [], note: '', supported: false, unsupportedReason: "Terminals aren't saved, so they can't have notes or tags.", renamable: true };
      // `unreadable` is not "none": a blank would become the baseline for a note write and lose the
      // real note. An absent record is a real "none".
      if (!store) return { tags: [], note: '', supported: true, unreadable: "conversation storage isn't available" };
      try {
        const rec = await store.get(await sessionProviderFor(resolved), resolved);
        if (!rec) return { tags: [], note: '', supported: true };
        const tags: string[] = [];
        // Reserved flags travel with the tags (the chip shows Priority as a built-in tag). Whitelisted to
        // SESSION_FLAG_NAMES so an internal flag key can never leak by being added to a record.
        const reserved: Partial<Record<string, boolean>> = {};
        for (const [k, v] of Object.entries(rec.flags)) {
          if (v.value && k.startsWith('tag:')) tags.push(k.slice(4));
          else if (v.value && (SESSION_FLAG_NAMES as string[]).includes(k)) reserved[k] = true;
        }
        // WHY: carry each applied tag's name and colour with the answer. A device that only WATCHES this chat
        // has a different tag list (tags are per device), so without these it knew the ids and drew nothing.
        // Read failure here just omits them (ids still answer); it never turns the whole read into a failure.
        const all = await listTagsForHost();
        const tagDefs = Array.isArray(all) ? all.filter((t) => tags.includes(t.id)) : undefined;
        return { tags, note: rec.note || '', supported: true, flags: reserved, ...(tagDefs ? { tagDefs } : {}) };
      } catch (e) { return { tags: [], note: '', supported: true, unreadable: e instanceof Error && e.message ? e.message : "the conversation's record could not be read" }; }
    },
  }),

  // ── Naming ───────────────────────────────────────────────────────────────────
  // get/set are the preference; title/rename are per conversation (live desktop id or saved id).
  // One implementation, so a phone cannot bypass the computer's gates.
  defineChannel({ name: IPC.SESSION_NAMING_GET, kind: 'handle', handler: () => ops().naming.get() as any }),
  defineChannel({ name: IPC.SESSION_NAMING_SET, kind: 'handle', handler: ({ value }) => ops().naming.set(value) as any }),
  defineChannel({ name: IPC.SESSION_NAMING_TITLE, kind: 'handle', handler: ({ sessionId, fallback }) => ops().naming.title(String(sessionId ?? ''), String(fallback ?? '')) as any }),
  defineChannel({ name: IPC.SESSION_NAMING_RENAME, kind: 'handle', peerAllowed: true, scope: 'session',
    // a watched chat is renamed on the device running it (which tells every device through the control log); this device keeps no record of its own
    watched: forwarded(({ title }: { sessionId: string; title: string }) => ({ title: String(title ?? '') }), (r) => ({ ok: false as const, error: watchFailureText(r) }), (result, { sessionId }) => {
      const out = result as { ok?: boolean; name?: string } | undefined;
      if (out?.ok && typeof out.name === 'string') remoteChats()?.noteRenamed(String(sessionId), out.name);
    }),
    handler: async ({ sessionId, title }, ctx) => {
    const out = await ops().naming.rename(String(sessionId ?? ''), String(title ?? '')) as { ok?: boolean; name?: string };
    if (out?.ok && typeof out.name === 'string') { const failed = await mirrorToControlLog(ctx, String(sessionId ?? ''), { rename: out.name }); if (failed) return failed as any; }
    return out as any;
  } }),
  // Your titles for Claude Code's session codes; read-only.
  defineChannel({
    name: IPC.SESSION_PEER_TITLES, kind: 'handle',
    handler: () => { const o = ops(); return loadPeerTitles(o.sessionManager.listSessions(), o.sessionIdMap); },
  }),
  // Stop one workflow. Driven here with the menu lock held, so no other device's keys mix in.
  defineChannel({
    name: IPC.SESSION_WORKFLOW_STOP, kind: 'handle',
    handler: async ({ sessionId, name }) => {
      const o = ops();
      const id = String(sessionId ?? '');
      if (!o.screens?.hasTerminal(id) || o.screens.queueInputBlock(id) !== null) return { ok: false as const, reason: 'busy' as const };
      const holder = 'workflow-stop';
      if (!menuAnswerLock.acquire(id, holder)) return { ok: false as const, reason: 'busy' as const };
      const release = terminalInputHold.begin(id);
      if (!release) { menuAnswerLock.release(id, holder); return { ok: false as const, reason: 'busy' as const }; }
      try {
        return await stopWorkflow(typeof name === 'string' && name ? name : undefined, {
          read: () => o.screens?.screenText(id) ?? null,
          // A deliberate drive of Claude Code's own screen (like the card drivers), so it bypasses the input gate.
          write: (d) => { if (o.sessionManager.sendInput(id, d)) o.screens?.noteInput(id, d); },
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          now: () => Date.now(),
        });
      } finally {
        menuAnswerLock.release(id, holder);
        release();
      }
    },
  }),
  // "Continue when my limit resets". The computer holds the timer, so a phone presses and cancels the same one.
  defineChannel({
    name: IPC.SESSION_LIMIT_RESUME, kind: 'handle', peerAllowed: true, scope: 'session',
    // The wait belongs to the chat: a watching device's press goes to the device that holds the timer.
    watched: forwarded(({ action }: { sessionId: string; action: string }) => ({ action }), () => ({ ok: false })),
    handler: async ({ sessionId, action }) => (await ops().limitResume?.action(String(sessionId ?? ''), action)) ?? { ok: false },
  }),

  // Which assistant programs the new-chat form's Terminal can offer. Only this computer's windows offer a terminal.
  defineChannel({
    name: IPC.SESSION_TERMINAL_PROGRAMS, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: [] },
    handler: () => detectTerminalPrograms(),
  }),

];

/** Entries whose handler never reads the bound ops, so they have nothing to wait for. */
const NEEDS_NO_BIND = new Set<string>([IPC.SESSION_SWITCH, IPC.TRANSCRIPT_PAGE]);

/** Other entries wait for the bind. The bound path must call the handler with no await:
 *  session:create claims its window before its first await. */
export const sessionChannels: MainChannelDef[] = sessionEntries.map((def) => NEEDS_NO_BIND.has(def.name) ? def : ({
  ...def,
  handler: (payload: any, ctx: any) => (boundOps ? def.handler(payload, ctx) : untilBound().then(() => {
    // A phone that disconnected during the wait must not have its request run (e.g. a create).
    if (ctx?.isConnected && !ctx.isConnected()) return undefined;
    return def.handler(payload, ctx);
  })),
}));
