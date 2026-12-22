// session.ts — the conversation channels (session:*, session-naming:*, transcript:page and
// transcript:read-meta), one table entry each, served to the computer's windows and to a phone.
//
// WHY (2026-09-30 one-core R3-4): these were written twice, in ipc-handlers.ts and as `case`s in
// remote-server.ts, and the two drifted. The bodies that need things only registerIpcHandlers
// builds (creating and destroying a session, the window-ownership bookkeeping) stay there as named
// closures and arrive through bindSessionOps; everything else lives here.
//
// WHAT A PHONE SEES, before -> now (the R3-4 report has the full list):
//   - session:list: the phone now gets each native session stamped with the provider it is bound to
//     (the computer always did), so the phone can show the right plan's usage.
//   - session:destroy: the phone used to run a shorter teardown; it now runs the computer's, which
//     also releases the conversation's hold and forgets it for Welcome back. It hears the session
//     end once (from the session exit), not twice.
//   - session:browse: the Resume list leaves out sessions already open on the computer through the
//     ONE id map (the audit's B1 fix by construction; the phone-only lookup is gone).
//   - session:set-tag / set-note: same writes, the computer's wording for the two refusal messages.
//   - session:get-meta: the phone now also gets the reserved flags (Priority etc.) the computer got.
//   - session:history: the computer now also finds a transcript whose project folder changed (the
//     phone always did).
//   - session:create: a plain terminal is still refused for a phone, now declared as table policy.
//   - session:set-flag stays refused for a phone; session:selected / terminal-ready stay computer-only.
import { noteFolderUsed } from '../folders-service';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { tagFlagKey } from '../../shared/tags';
import { listTagsForHost } from '../conversations/tag-registry-service';
import { SESSION_FLAG_NAMES, type PastSession, type SessionFlagName, type SessionInfo, type SessionProvider, type TranscriptPageRequest, type TranscriptPageResult } from '../../shared/types';
import { listPastSessions, loadHistory, SAFE_ID_RE } from '../session-browser';
import { readTranscriptMeta } from '../transcript-utils';
import type { Publish } from '../publish';
import type { SessionLiveFacts } from '../session-live';
import type { SessionScreens } from '../session-screens';
import { openSession, openPtyOnly, type NativeLive } from '../session-open';
import { isSendId, SEND_OUTCOMES_MAX_IDS } from '../../shared/send-outcome-types';
import { isClaudeControlRequest, type ClaudeControlRequest, type ClaudeControlResult } from '../../shared/claude-control-types';
import type { SessionRecords } from '../session-record';
import { readTranscriptPage } from '../transcript-page';
import { menuAnswerLock } from '../menu-answer-lock';
import { stopWorkflow } from '../../shared/workflow-stop-driver';
import { shareInFlight } from '../share-in-flight';
import { perfMark } from '../perf-marks';
import { getConversationStore, noteFlagChanged, noteSessionNote, emitConversationMetaChanged } from '../conversations/service';
import type { SessionManager } from '../session-manager';
import type { NativeSessionHost } from '../harness/native-session-host';
import type { WindowRegistry } from '../window-registry';
import type { WelcomeBackStore } from '../welcome-back-store';
import { loadPeerTitles } from '../peer-sessions';
import { defineChannel, type MainChannelDef } from './channel-def';
import { noteMilestone } from '../analytics-service';
import { remoteChats } from '../mesh-remote-chats';
import { watchedCall, watchFailureText } from './watched';
import { meshHost, notifyHostMeta } from '../mesh/watch/app-bridge';
import { activeMeshUi } from '../mesh/active';
import { reportFailure } from '../report-failure';
import { log } from '../logger';
import { SEND_REFUSALS } from '../../shared/send-refusal';
import { answerAfterStoppedRefusal } from '../claude-stopped-refusal';

/** What registerIpcHandlers hands over: the shared maps and objects, and the few bodies that lean on
 *  its private state. A phone and the computer's windows reach the same ones. */
export interface SessionOps {
  queueAction?: import('../../shared/conversation-queue-channel-types').ConversationQueueBridge['action'];
  // WHY createSession too (2026-09-30 one-core R3-6): engine:run-in-terminal opens its plain-shell session through
  // the same manager, for a window and for a phone.
  sessionManager: Pick<SessionManager, 'listSessions' | 'sendInput' | 'resizeSession' | 'getSession' | 'createSession' | 'control' | 'isControlReady' | 'claudeBridgeForQueues'> & Partial<Pick<SessionManager, 'talkOnlyBlocks'>>;
  /** desktop session id -> conversation id (session-state.ts): the ONE copy. */
  sessionIdMap: Map<string, string>;
  nativeHost: NativeSessionHost;
  stampProviderTypes(rows: SessionInfo[]): Promise<SessionInfo[]>;
  windowRegistry?: WindowRegistry;
  welcomeBackStore?: WelcomeBackStore;
  /** `sender` is the calling window (computer) or null (phone). Called synchronously: ownership must be
   *  claimed before its first await (tests/ipc-handlers-create-ownership.test.ts). */
  createSession(sender: { id: number; isDestroyed?: () => boolean } | null, opts: any): Promise<any>;
  destroySession(sessionId: string): Promise<boolean>;
  /** Will a resume with the switch left alone skip permissions? (resume-mode-sources.ts) */
  resumeSkip(sessionId: string, projectPath: string): Promise<boolean | null>;
  /** `windowId` is the window whose terminal mounted (ctx.sender.id); flow control needs to know WHICH terminal is ready. */
  signalTerminalReady(sessionId: string, windowId?: number): void;
  /** Terminal flow control (perf): a window finished drawing `chars` characters of this session's output. */
  ackTerminalOutput(sessionId: string, windowId: number | undefined, chars: number): void;
  /** A window cut its hidden-window backlog and asks the program to repaint once. */
  requestTerminalRepaint(sessionId: string, windowId?: number): void;
  /** One page of a conversation's history: the SAME body for a window and a phone (resume boundaries, watchers, the transcript
   *  file by id). WHY one (one-core R5-2): see ipc-handlers.ts transcriptPage. */
  transcriptPage(req: TranscriptPageRequest): Promise<TranscriptPageResult>;
  /** The phantom-record gate: may a write reach the conversation store for this id? */
  canWriteStoreRecord(sessionId: string): boolean;
  /** The one way a session-scoped push leaves the core: the session's windows, every phone, and its record. */
  publish: Publish;
  /** The computer's reading of a Claude Code session's live facts (one-core R5-4a). */
  liveFacts?: SessionLiveFacts;
  /** The computer's own copy of each Claude Code terminal (one-core R5-4b): told what is typed and the terminal's size. */
  screens?: SessionScreens;
  naming: {
    get(): Promise<unknown>;
    set(value: unknown): Promise<unknown>;
    title(sessionId: string, fallback: string): Promise<unknown>;
    rename(sessionId: string, title: string): Promise<unknown>;
  };
}

let boundOps: SessionOps | null = null;
// WHY (2026-09-30 one-core R3-5, review F4): the phone's socket opens before registerIpcHandlers has
// bound these, and for those first seconds a phone's session or naming call used to be answered
// ("Sessions are not ready yet") instead of served. A call that arrives unbound now WAITS for the bind
// (up to BOOT_WAIT_MS) and then runs normally; the computer's own door registers after the bind, so it
// never waits.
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

// One scan answers every browse made while it runs with the same live sessions excluded
// (share-in-flight.ts has the why: two full scans per first open).
const browseOnce = shareInFlight<Awaited<ReturnType<typeof listPastSessions>>>();

/**
 * The Resume list with the chats of every paired device in it (Mesh, owner decks "Chats"). WHY it returns the very same promise when the Mesh is off: with the switch off the list
 * is byte for byte today's and nothing of the Mesh is loaded. With it on, the merge module is loaded on first use; a failure there is reported and the plain list still shows
 * (a person never loses their own chats because another device's could not be read).
 */
function withMeshChats(rows: Promise<PastSession[]>, openIds?: ReadonlySet<string>): Promise<PastSession[]> {
  const ui = activeMeshUi();
  if (!ui) return rows;
  return rows.then(async (list) => {
    try {
      const facts = await ui.chatFacts();
      if (!facts) return list;
      const merged = (await import('../mesh/browse-rows')).mergeMeshRows(list, facts, openIds);
      // WHY here, async and cached (owner deck mesh-sync-talk-only-offer): the rows carry whether their project is on this device, so no screen ever asks per row
      return (await import('../mesh/project-here')).markMissingProjects(merged, Date.now, (d) => ui.localFolder(d));
    } catch (cause) {
      reportFailure({ what: 'add the chats of the other devices to the Resume list (it shows this device\'s own)', cause, where: 'mesh.resume-list' });
      return list;
    }
  });
}

/**
 * The chat's close (session:destroy), from a window, a phone or a paired device. Destin: "closing a conversation should move it out of active sessions on every device".
 * WHY it travels ONLY with `userClose`: session:destroy is also how the app ends a chat's old copy for a MOVE and for "Continue here", and how a start that was abandoned is cleaned up. Those are plain local
 * teardowns and must never tell another device anything (they would kill the chat that just started elsewhere). Only the person's own close actions (tab X, the session dropdown, the buddy's X, a phone's close) pass
 * `userClose: true`. Quitting, sleeping, a crash or a restart never come through here at all.
 * WHY the mark names the OPEN it closes (`instance`): a device ends a chat only if its running open is the one named, so a close can never end a newer open, however late it arrives.
 * A failed note is logged, never a failed close: the tab closes either way. A close whose open is not known travels nowhere (when in doubt, leave the chat open).
 */
async function closeSession(sessionId: string, userClose: boolean): Promise<boolean> {
  const ui = userClose ? activeMeshUi() : null; const w = remoteChats();
  // WHY read before the teardown: the chat id and open of a live session are only known while it lives.
  const watched = w?.owns(sessionId) ?? false;
  const watchedVersion = watched ? w!.versionOf(sessionId) : null;
  const chat = !ui ? null : watchedVersion ? ui.chatOfVersion(watchedVersion) : meshHost()?.chatIdForSession(sessionId) ?? null;
  const instance = !ui ? null : watched ? w!.instanceOf(sessionId) : meshHost()?.instanceOf?.(sessionId) ?? null;
  let closed: boolean;
  // WHY (review): a watch tab whose open is not known would close without telling anyone, and the chat would stay open on the device running it. The running device is asked to close its current open itself.
  if (watched && ui && chat && !instance) {
    const r = await w!.call(sessionId, 'mesh:close-chat', {});
    log('INFO', 'Mesh', `close asked of the device running the chat (open not known here): ${r.ok ? 'done' : `not done (${r.reason})`}`);
    if (!r.ok) reportFailure({ what: 'close the chat on the device running it (this tab is closed; the chat may still be open there)', cause: r.reason, where: 'mesh.chat-closed' });
  }
  // WHY every close and not only the person's: this is the only door that closes a moved chat's leftover tab (the hand-over itself ends sessions without it), and its pending open must stop with it
  activeMeshUi()?.tabClosed?.(sessionId);
  if (watched) { w!.close(sessionId); closed = true; } else closed = await ops().destroySession(sessionId);
  // WHY a line for every decision (a close that never reached the other device left no trace): ids are cut short, no chat text.
  log('INFO', 'Mesh', `close requested: travels=${userClose && !!ui}, chat known=${!!chat}, open known=${!!instance}, closed here=${closed}`);
  if (closed && ui && chat && instance) await ui.userClosedChat(chat, instance).catch((cause) => reportFailure({ what: 'tell the other devices this chat was closed', cause, where: 'mesh.chat-closed' }));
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
    const candidate = ui.chatKeyFor(ops().nativeHost.isNativeSessionId(id) ? 'native' : 'claude-code', id);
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
  const store = getConversationStore();
  if (!store) return 'claude';
  try { return (await store.get('native', resolved)) ? 'native' : 'claude'; }
  catch { return 'claude'; }
}

/** `<audience key>:<session id>` for each phone just sent a session's terminal alone, so its ordinary open leaves it out (session:open). */
const ptyCutServed = new Set<string>();
const SAVE_REFUSED = 'Could not save — conversation storage is not available on this device.';

/** After a meta write: tell the owning window and every phone, and refresh the search index. */
function announceMeta(resolved: string, change: Record<string, unknown>): void {
  // Windows get (sessionId, change); phones get {sessionId, ...change} — the shapes the old pair sent (one-core R5-1).
  // WHY everyPhone (one-core R5-3): `resolved` is the conversation's CLAUDE id, which no phone watches; per-session delivery would
  // otherwise deliver this to nobody (found by the dev smoke: a tag change reached only a phone that watched every conversation).
  ops().publish(resolved, IPC.SESSION_META_CHANGED, { sessionId: resolved, ...change }, { windowArgs: [resolved, change], everyPhone: true });
  emitConversationMetaChanged();
  // WHY: a device watching this chat does not hear the window event above; tell the mesh so it can say "read it again" to them.
  notifyHostMeta(resolved);
}

/** The transcript file for a conversation id, probing the caller's project-folder hint FIRST and scanning
 *  the projects directory only on a miss.
 *  WHY (2026-09-30 one-core R3-5, review F3): both doors listed ~/.claude/projects on every call even
 *  when the hint was right (the common case: one stat would do); a long scroll-up pages dozens of times.
 *  The caller has already checked `sessionId` against SAFE_ID_RE; the hint is checked here before it can
 *  shape a path. Returns the project folder name, or '' when no transcript is found. */
export async function findTranscriptSlug(sessionId: string, slugHint: unknown): Promise<{ slug: string; projectsDir: string }> {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  const exists = (slug: string) => fs.promises.access(path.join(projectsDir, slug, sessionId + '.jsonl')).then(() => true, () => false);
  const hint = typeof slugHint === 'string' && SAFE_ID_RE.test(slugHint) ? slugHint : '';
  if (hint && await exists(hint)) return { slug: hint, projectsDir };
  const slugs = await fs.promises.readdir(projectsDir).catch(() => [] as string[]);
  for (const slug of slugs) {
    if (slug !== hint && await exists(slug)) return { slug, projectsDir };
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

/** Also used for late mod receipts after an invoke timed out; these updates are idempotent. */
export function recordClaudeControlResult(records: Pick<SessionRecords, 'noteSend' | 'noteSendRefused'> | undefined, sessionId: string, request: ClaudeControlRequest, result: ClaudeControlResult, mayClearRefusal = true): void {
  if (!records || request.kind !== 'send-text') return;
  // WHY noteMilestone (2026-11-25): a control send-text bypasses `session:input`, so it counted as no message.
  if (result.status === 'accepted') { records.noteSend(sessionId, request.sendId); noteMilestone('first_message'); }
  else if (mayClearRefusal && (result.status === 'rejected' || result.status === 'unavailable')) records.noteSendRefused(sessionId, request.sendId);
}

/** While a chat of this device is being moved away: the name to say ("Moving this chat to Desktop"), else null. WHY here: every way a message reaches the chat (a window, a phone, a paired device) goes through these handlers. */
export function meshMoveHold(sessionId: string): string | null {
  const chat = meshHost()?.chatIdForSession(sessionId);
  return chat ? (activeMeshUi()?.sendHeld(chat) ?? null) : null;
}

/**
 * True when the chat that PRODUCED a path is one ANOTHER device runs. WHY by origin (Destin, watching deck W-13: "a chat another device runs must never read, or act on, this device's files"): a path in a watched chat names a file on the OTHER
 * device; opening the same path here would open a different file that happens to share it. The first version asked "is the asking window showing a watched chat", which also refused Settings, project and download actions in that window with a
 * false "on another device". Now each open/reveal request carries the chat it came from (renderer chat-shell.ts); a request with no chat origin is never refused here.
 */
export function isWatchedOrigin(originSessionId: unknown): boolean {
  return typeof originSessionId === 'string' && originSessionId.length > 0 && !!remoteChats()?.owns(originSessionId);
}

/** The one sentence every refused entry says while a chat is being moved away (text, where there is some, stays where the person typed it). */
export const movingWords = (to: string): string => `Moving this chat to ${to}. Try again in a moment.`;

const sessionEntries: MainChannelDef[] = [
  // ── Lifecycle ────────────────────────────────────────────────────────────────
  defineChannel({
    name: IPC.SESSION_CREATE, kind: 'handle',
    // Called synchronously, no await before it: the window must claim the session before the first await.
    handler: (opts, ctx) => {
      if (!boundOps) throw new Error('Session opening is not ready. Try again.');
      // Card #143 b (review 2026-11-13): the folder list orders by last use, and ONLY a session the person starts counts. This channel
      // is what the New session form and Project View call; a resumed conversation (resumeSessionId) and every session the app makes
      // itself (specialists, Development, setup chats) never come through here with a folder the person chose, so none of them can
      // float a folder (Home, say) to the top unchosen.
      // Stamped only AFTER the session really exists, so a failed start does not move a folder. The call below still runs
      // synchronously (the window must claim the session before the first await).
      const started = boundOps.createSession(ctx.sender ?? null, opts);
      if (typeof opts?.cwd === 'string' && opts.cwd && !opts.resumeSessionId) {
        const cwd = opts.cwd;
        void Promise.resolve(started).then((info: any) => { if (info && typeof info.id === 'string' && info.id) noteFolderUsed(cwd); }, () => {});
      }
      return started;
    },
    // This payload reaches createSession unfiltered, so without this a phone could ask for
    // `{provider:'shell', cwd:'/'}`. BE PRECISE ABOUT WHAT THIS BUYS: it does NOT stop a signed-in phone
    // from reaching a shell (engine:run-in-terminal and session:input are open to it too). What it removes
    // is what that payload alone would carry — a phone-chosen folder and an initialCommand nothing
    // validated. The property that matters — the APP never runs a command for anyone — is enforced by
    // prepareRunInTerminal, not here.
    // WHY the mesh fields too: `talkOnly`, `meshStart` and `contextNote` change what the assistant may do and are set only by the Mesh's own start; a phone's payload never carries them.
    remoteGuard: (opts) => (opts?.provider === 'shell'
      ? { ok: false, error: 'A terminal session can only be opened from the app itself.' }
      : (opts?.talkOnly !== undefined || opts?.meshStart !== undefined || opts?.contextNote !== undefined)
        ? { ok: false, error: 'This kind of start can only be made by the app itself.' }
        : undefined),
    // A phone's failed start answers the request instead of leaving it to time out.
    remoteOnError: (error) => ({ ok: false, error: error instanceof Error ? error.message : 'Could not open this conversation.' }),
  }),
  defineChannel({ name: IPC.SESSION_DESTROY, kind: 'handle', handler: ({ sessionId, userClose }) => closeSession(sessionId, userClose === true) }),
  defineChannel({
    name: IPC.SESSION_LIST, kind: 'handle',
    // Stamp each native session with the TYPE of the provider it is bound to: two providers can list the
    // same model id (an OpenAI key and the ChatGPT plan both have `gpt-5.5`), and the session knows which
    // one it is bound to; the model id does not.
    handler: async (_p, ctx) => {
      const all = await ops().stampProviderTypes(ops().sessionManager.listSessions());
      const registry = ops().windowRegistry;
      // A phone has no window: it sees every session. A window sees its own; a session with no owner yet
      // (started from a phone) belongs to the primary window.
      if (ctx.door === 'remote' || !registry) return all;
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
  // Each window reports the session it shows; main caches it per window so the phone snapshot and
  // session:destroyed can tell a phone what the computer is showing. A phone has no window and must never
  // write that cache: refused, silently, as a push is.
  defineChannel({
    name: IPC.SESSION_SELECTED, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId }, ctx) => { if (ctx.windowId != null) ops().windowRegistry?.setSelectedSession(ctx.windowId, typeof sessionId === 'string' ? sessionId : null); },
  }),
  // Switching is client-side state; this exists so the request is answered on every bridge.
  defineChannel({ name: IPC.SESSION_SWITCH, kind: 'handle', handler: () => ({ ok: true as const }) }),

  // WHY a separate channel: terminal keys and plan/menu answers must never be inferred as chat controls.
  defineChannel({
    name: IPC.SESSION_CLAUDE_CONTROL, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async (payload, ctx): Promise<ClaudeControlResult> => {
      const { sessionId, request } = payload ?? {};
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || !isClaudeControlRequest(request)
        || (request.kind === 'send-text' && !isSendId(request.sendId))) {
        return { status: 'rejected', message: 'This Claude control request is not supported.' };
      }
      // A chat this window only watches: typed text and stop go to the device running it (never to a local session of the same id: there is none).
      const watching = remoteChats();
      if (watching?.owns(sessionId)) return watching.control(sessionId, request);
      // WHY: old remote bundles may still request mods Stop. Prove no dispatch so their existing Escape fallback is safe.
      if (request.kind === 'stop') return { status: 'unavailable' };
      // A chat that is being moved to another device takes no NEW message from the moment the move asks (mesh/move-chat.ts hold): answered loudly, the text stays in the box.
      // (M7: every kind, so /compact, /clear and a model change are held too; Stop was answered above and is never held)
      { const held = meshMoveHold(sessionId); if (held) return { status: 'rejected', message: movingWords(held) }; }
      const o = ops(); const records = ctx.runtime?.records;
      // WHY: rejecting a conflicting reuse of an ID must not erase the original operation's uncertainty.
      const newPending = request.kind === 'send-text' ? records?.noteSendPending(sessionId, request.sendId) : false;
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
      return answer;
    },
  }),

  // ── Terminal traffic (fire-and-forget) ───────────────────────────────────────
  // WHY these two call straight through: they run at typing speed. The table lookup is one Map read and
  // the desktop door calls the handler directly (no promise hop), so they carry no overhead they lacked.
  // `notice` (a typed chat command, one-core R5-4a) is still accepted from older screens but no longer read: the model-switch divider
  // comes from the transcript's own record of the switch (2026-10-22).
  defineChannel({
    name: IPC.SESSION_INPUT, kind: 'on',
    handler: ({ sessionId, text, sendId }, ctx) => {
      // M7: typing straight into the terminal of a chat that is being moved away is held too (it would feed the session that is about to end). A lone Escape or Ctrl-C (a stop) still goes through; there is nowhere to show a message, so the keys are simply not sent for these few seconds.
      if (typeof text === 'string' && /[^\x00-\x1f]|\r|\n/.test(text) && meshMoveHold(sessionId)) return;
      const o = ops();
      // Only a write that reached the terminal is a fact worth announcing (a refused one changed nothing).
      if (o.sessionManager.sendInput(sessionId, text)) {
        o.liveFacts?.noteInput(sessionId, text);
        // WHY (two-computer test: after Auto -> Normal on the running device, a watching device kept saying AUTO MODE for good): Claude Code draws no footer for its plain mode, so nothing ever told this device's own record
        // that the mode had changed, and that record is what the status push sends to watchers. A Shift+Tab typed here is read off the screen once it settles, exactly as a step asked for by a watcher already is (peer-actions.ts).
        if (text === '\x1b[Z') {
          const screens = o.screens;
          o.liveFacts?.noteModeStepped(sessionId, () => (!screens || screens.queueInputBlock(sessionId) !== null ? { covered: true, screen: null } : { covered: false, screen: screens.visibleScreen(sessionId) }));
        }
        // A submitted line (Enter) is a sent message: the setup staircase's last step (deck U-2).
        // One in-memory check after the first time — this runs at typing speed.
        // A bare answer to a terminal prompt (Enter, a menu number, y/n) is not a message.
        if (typeof text === 'string' && text.includes('\r') && !/^\s*(\d{1,2}|y|n|yes|no)?\s*$/i.test(text)) { noteMilestone('first_message'); ctx.runtime?.records?.noteInputTaken?.(sessionId); /* WHY (run 19): taken but not yet a user line: a move must wait for it */ }
        o.screens?.noteInput(sessionId, text);
        // The write was accepted, so the computer "received" this send: a phone that lost its connection right after can learn that (R5-4b).
        if (sendId !== undefined) ctx.runtime?.records.noteSend(sessionId, sendId);
      }
    },
  }),
  defineChannel({ name: IPC.SESSION_RESIZE, kind: 'on', handler: ({ sessionId, cols, rows }) => { const o = ops(); o.sessionManager.resizeSession(sessionId, cols, rows); /* the computer's screen copy follows the PTY worker's size report (pty-size), not this request */ } }),
  // The renderer says its terminal is mounted; main then releases the output it buffered. A phone needs no
  // such gate (it replays the PTY buffer on connect), so the message is dropped silently.
  defineChannel({
    name: IPC.TERMINAL_READY, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId }, ctx) => { ops().signalTerminalReady(sessionId, ctx.sender?.id); },
  }),
  // Terminal flow control (perf, 2026-10-04): "this terminal finished drawing N characters" lets main lift the brake on a flooding program.
  // WHY desktopOnly + silent refusal: only a desktop window's OWN terminal may release the brake, so a slow phone can never stall the
  // desktop's program; the shim does not send it and a stray/older client's copy is dropped before the handler runs.
  defineChannel({
    name: IPC.TERMINAL_ACK, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId, chars }, ctx) => { ops().ackTerminalOutput(sessionId, ctx.sender?.id, chars); },
  }),
  // A hidden window's backlog was cut: ask the program to repaint once. Same window-only rule (a phone must not resize the desktop's terminal).
  defineChannel({
    name: IPC.TERMINAL_REPAINT, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId }, ctx) => { ops().requestTerminalRepaint(sessionId, ctx.sender?.id); },
  }),
  // WHY a channel: the window's console never reaches desktop.log. Only a known reason is written, never message text.
  defineChannel({
    name: IPC.NOTE_SEND_REFUSED, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },
    handler: ({ sessionId, reason }) => { if ((SEND_REFUSALS as readonly string[]).includes(reason)) log('INFO', 'Send', 'Send refused', { sessionId: String(sessionId).slice(0, 64), reason }); },
  }),
  // One device at a time answers a menu by verified navigation — the SAME lock the computer's windows use.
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
    handler: (payload) => {
      const { sessionIdMap, sessionManager, nativeHost } = ops();
      // Collect the conversation ids of the sessions open right now so the Resume list leaves them out.
      // A live session's desktop id is a separate UUID from its Claude transcript id, so it is mapped
      // through the ONE id map; filtered to mappings whose desktop session still exists (the map is a
      // cache, not truth — a stale entry once hid a CLOSED session until restart).
      const activeIds = new Set<string>();
      for (const [desktopId, claudeId] of sessionIdMap.entries()) {
        if (sessionManager.getSession(desktopId)) activeIds.add(claudeId);
      }
      // WHY (2026-09-30 one-core R3-5, review F2): a NATIVE session's desktop id IS its conversation id, but
      // it is entered in the map only after its native start finishes; browsing in that window offered the
      // brand-new conversation as resumable. The old phone lookup excluded every live id; this keeps that for
      // native ids only (a Claude desktop id matches no transcript, and the tests pin it stays out).
      // WHY provider, not nativeHost.isNativeSessionId (hitch audit 2026-11-27): that fell back to a synchronous
      // scan of the whole native sessions folder once PER open session on every browse. An open session's
      // SessionInfo is stamped provider:'native' at creation, before its native start finishes — so this also
      // covers the start-up window the WHY above describes, with no disk read at all.
      for (const live of sessionManager.listSessions()) {
        if (live.provider === 'native') activeIds.add(live.id);
      }
      // Native rows join the SAME enrichment pass Claude Code rows get (flags/tags/note/device/title
      // precedence, lastUsedModel); NativeSessionHost stays the one source of truth for what exists.
      // WHY includeOpen (spec 2026-10-16, a page's chat list): the Resume list leaves open chats out, but a page
      // that shows "Working" needs them, with the same names, tags and notes. They come from the same scan with
      // nothing excluded and the ones open right now marked `open` — the app's own id map is the only thing that
      // knows which transcript belongs to which open tab, so the mapping cannot be done by the page. New row
      // objects, never a change to the shared in-flight answer another caller may be holding.
      if (payload?.includeOpen === true) {
        return withMeshChats(browseOnce(`all:${[...activeIds].sort().join(',')}`, async () => {
          const nativeEntries = await nativeHost.listAsync();
          const rows = await listPastSessions(undefined, nativeEntries);
          return rows.map((r) => (activeIds.has(r.sessionId) ? { ...r, open: true } : r));
        }), activeIds);
      }
      return withMeshChats(browseOnce([...activeIds].sort().join(','), async () => {
        perfMark('bg:browse:native-list:start');
        const nativeEntries = await nativeHost.listAsync();
        perfMark('bg:browse:native-list:done', { native: nativeEntries.length });
        return listPastSessions(activeIds, nativeEntries);
      }), activeIds);
    },
  }),
  defineChannel({
    name: IPC.SESSION_HISTORY, kind: 'handle',
    handler: async ({ sessionId, projectSlug, count, all }) => {
      // Validate the id BEFORE probing the disk: loadHistory's own guard only runs after a probe, so a
      // traversal-shaped id would make the probe a file-existence oracle. The typeof check matters too:
      // SAFE_ID_RE.test(undefined) coerces to the string "undefined", which the regex accepts.
      if (typeof sessionId !== 'string' || !SAFE_ID_RE.test(sessionId)) return [];
      // WHY (2026-09-30 one-core R3-5, F3): the caller's slug is probed first and the directory scanned only
      // on a miss (findTranscriptSlug); SAFE_ID_RE gates both before they can shape a path.
      const { slug: foundSlug } = await findTranscriptSlug(sessionId, projectSlug);
      if (!foundSlug) return [];
      return loadHistory(sessionId, foundSlug, count, all);
    },
  }),
  // Model + context from a transcript file (first/last byte-range reads). Accepts { path } or a raw string,
  // and rejects anything else BEFORE touching path.resolve, so a malformed frame answers null.
  defineChannel({
    name: IPC.READ_TRANSCRIPT_META, kind: 'handle',
    handler: async (payload) => {
      const transcriptPath = (payload && typeof payload === 'object' && 'path' in payload) ? (payload as { path: unknown }).path : payload;
      if (typeof transcriptPath !== 'string') return null;
      try {
        const claudeProjects = path.join(os.homedir(), '.claude', 'projects');
        const resolved = path.resolve(transcriptPath);
        // + path.sep so a sibling dir like ~/.claude/projects-evil can't pass the prefix check
        if (!resolved.startsWith(claudeProjects + path.sep)) return null;
        return await readTranscriptMeta(transcriptPath);
      } catch { return null; }
    },
  }),
  // Paged history: the newest page, then each older one as the reader scrolls up. ONE body for a window and a phone
  // (one-core R5-2): a page depends on the session, not on who asks.
  defineChannel({
    name: IPC.TRANSCRIPT_PAGE, kind: 'handle',
    handler: (req) => ops().transcriptPage(req),
  }),
  // The ONE way a screen is filled (one-core R5-2, session-open.ts): the newest page, the record's recent past and what only
  // memory holds, or just the events a reconnecting screen missed. From the moment it arrives until the answer is sent, this
  // screen's pushes for the session are held (audience-fill.ts), so the answer and the live stream never overlap or leave a gap.
  defineChannel({
    name: IPC.SESSION_OPEN, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async (req, ctx) => {
      // A chat this window only WATCHES (it runs on another device, mesh-remote-chats.ts): answered from the mesh proxy's fill, with the same hold the local path uses below so the
      // answer and the live stream never overlap. Only a window can show one; a phone asking is told the chat is not here.
      const watched = remoteChats();
      const watchedId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      if (watched && watchedId && watched.owns(watchedId) && ctx.runtime) {
        const rt = ctx.runtime; const sessionId = watchedId;
        if (ctx.door !== 'desktop' || ctx.windowId === undefined) return { ok: false as const, error: 'That conversation is not open on this computer.', gone: true };
        const key = `w${ctx.windowId}`;
        rt.fills.begin(key, sessionId, { reset: true });
        const answer = watched.open(sessionId, ctx.windowId);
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
      // The terminal alone (one-core sync-fix2): a phone's terminal no longer waits for the chat page. Joined to the terminal stream and cut in the same synchronous step,
      // so the frames that follow continue exactly from the answer. No hold, no chat subscription: the ordinary open still follows and fills the chat.
      if (req?.ptyOnly === true && audience?.socket && sessionId) {
        const reply = openPtyOnly({ knows: (id) => !!o.sessionManager.getSession(id), records: rt.records }, req);
        if (reply.ok) {
          o.windowRegistry?.subscribePty(sessionId, audience.id);
          ptyCutServed.add(`${audience.key}:${sessionId}`);
          // Bounded (branch review F8): an entry is removed by the ordinary open that follows, which a dropped connection never sends.
          if (ptyCutServed.size > 256) ptyCutServed.delete(ptyCutServed.values().next().value as string);
        }
        return reply as unknown as Awaited<ReturnType<typeof openSession>>;   // same channel, its own small shape (PtyOnlyReply)
      }
      // WHY (2026-10-22 phone reliability): a phone asks for the terminal alone and then the ordinary open, both carrying its terminal
      // position — and both answers carried the terminal, up to 4 M characters, the second only to be thrown away. Over the slow relay a
      // phone used, that doubled a conversation's first load. The terminal answer just went out first on this same socket, so the
      // ordinary one leaves it out. A phone that never asks for the terminal alone (an older page) still gets it here.
      if (audience?.socket && sessionId && ptyCutServed.delete(`${audience.key}:${sessionId}`) && req?.pty) req = { ...req, pty: undefined };
      if (audience && sessionId) {
        rt.fills.begin(audience.key, sessionId, { reset: true });
        // A phone gets a session's pushes once it has opened it: the same "this audience member wants this session" fact a
        // buddy window's subscribe is (R5-1). Joined BEFORE the head is sampled so nothing between them is missed.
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

  // End a phone's watch of one session (one-core R5-3). The phone keeps what it has drawn and is sent nothing more for this session
  // (the summary keeps flowing), until it opens it again: `session:open` is the only thing that starts a watch.
  // WHY a window gets a plain "ok" and nothing happens: a window's audience is ownership and its own subscriptions (the buddy), which
  // other channels manage; per-session delivery is a phone's concern only, and the computer's windows must not be affected by it.
  defineChannel({
    name: IPC.SESSION_UNWATCH, kind: 'handle',
    handler: async (req, ctx) => {
      const sessionId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      if (ctx.door !== 'desktop' && ctx.audienceId !== undefined && sessionId) {
        ops().windowRegistry?.unsubscribe(sessionId, ctx.audienceId);
        // An open still in flight must not deliver its held pushes to a screen that has just said it no longer wants them.
        ctx.runtime?.fills.cancel(`s${ctx.audienceId}`, sessionId);
      }
      return { ok: true as const };
    },
  }),

  // "Did the computer get my message?" (one-core R5-4b). A screen that lost its connection mid-send asks what the record noted for the ids it has
  // no echo for. Read-only; any screen may ask about any session it can see (an id says nothing about the message's text).
  defineChannel({
    name: IPC.SESSION_SEND_OUTCOMES, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: (req, ctx) => {
      const sessionId = typeof req?.sessionId === 'string' ? req.sessionId : '';
      const ids = (Array.isArray(req?.ids) ? req.ids : []).slice(0, SEND_OUTCOMES_MAX_IDS);
      // Destin, watching deck W-13, 2026-12-07: full parity. For a chat this window only watches, the device running it holds the record of what it received: ask it (a peer asking is served from the host's own record, below).
      const watching = remoteChats();
      if (sessionId && watching?.owns(sessionId)) return watching.sendOutcomes(sessionId, ids.filter(isSendId), typeof req?.epoch === 'string' ? req.epoch : undefined);
      if (!ctx.runtime || !sessionId) return { epoch: null, outcomes: Object.fromEntries(ids.filter(isSendId).map((i) => [i, 'unknown' as const])) };
      return ctx.runtime.records.sendOutcomes(sessionId, ids, req?.epoch);
    },
  }),

  // ── Flags, tags, notes ───────────────────────────────────────────────────────
  // Set a named flag (complete, priority, ...).
  // WHY open to a phone now (2026-10-01 one-core R6-1; Destin, 2026-09-30: "a phone may set session flags (complete, priority). Yes."):
  // it was refused only because the phone's old code had no case for it. The body is the computer's own, so a phone's flag lands in the
  // same store record and is announced to every screen the same way. Tags and notes were already open to a phone.
  defineChannel({
    name: IPC.SESSION_SET_FLAG, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId, flag, value }, ctx) => {
      if (!SESSION_FLAG_NAMES.includes(flag as SessionFlagName)) return { ok: false as const, error: `unknown flag: ${flag}` };
      // Destin, watching deck W-13, 2026-12-07: full parity. A chat this window only WATCHES is flagged by the device running it, and nothing is written here: the phantom-record gate below
      // is about THIS device's store, and a watched chat's id is another device's (a record written for it would be a phantom, synced everywhere and never pruned).
      const w = watchedCall(sessionId, 'session:set-flag', { flag, value: !!value }, (r) => ({ ok: false as const, error: watchFailureText(r) })); if (w) return w as any;
      const { sessionIdMap, nativeHost } = ops();
      const resolved = sessionIdMap.get(sessionId) || sessionId;
      try {
        // Flags are STORE-ONLY. Phantom-record gate: only write when `resolved` is a CLAUDE id (the mapping
        // is known) or the id is not a live desktop session (Resume Browser rows pass claude ids for past
        // sessions). Without it, flagging a LIVE session before its SessionStart hook maps it would seed a
        // flag-only record keyed by the desktop UUID — synced to every device and never pruned.
        if (ops().canWriteStoreRecord(sessionId)) {
          const res = await noteFlagChanged(resolved, flag, !!value, nativeHost.isNativeSessionId(resolved));
          if (!res.ok) return { ok: false as const, error: SAVE_REFUSED };
        }
        announceMeta(resolved, { flag, value: !!value });
        return (await mirrorToControlLog(ctx, sessionId, { flag, on: !!value })) ?? { ok: true as const };
      } catch (e: any) { return { ok: false as const, error: e?.message || String(e) }; }
    },
  }),
  defineChannel({
    name: IPC.SESSION_SET_TAG, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId, tagId, value }, ctx) => {
      if (typeof tagId !== 'string' || !tagId.startsWith('tag_')) return { ok: false as const, error: `invalid tag id: ${tagId}` };
      const w = watchedCall(sessionId, 'session:set-tag', { tagId, value: !!value }, (r) => ({ ok: false as const, error: watchFailureText(r) })); if (w) return w as any;
      const { sessionIdMap, nativeHost } = ops();
      const resolved = sessionIdMap.get(sessionId) || sessionId;
      const key = tagFlagKey(tagId);
      try {
        // Same phantom-record gate as set-flag. Tags are stored as `tag:<id>` flags; the provider is derived,
        // not hardcoded, so the write lands in the bucket get-meta / browse read it back from.
        if (ops().canWriteStoreRecord(sessionId)) {
          const res = await noteFlagChanged(resolved, key, !!value, nativeHost.isNativeSessionId(resolved));
          if (!res.ok) return { ok: false as const, error: SAVE_REFUSED };
        }
        announceMeta(resolved, { flag: key, value: !!value });
        return (await mirrorToControlLog(ctx, sessionId, { flag: key, on: !!value })) ?? { ok: true as const };
      } catch (e: any) { return { ok: false as const, error: e?.message || String(e) }; }
    },
  }),
  defineChannel({
    name: IPC.SESSION_SET_NOTE, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId, note }, ctx) => {
      // WHY a note edited while the device running the chat is OFF is written to the Mesh directly (2026-12-18): it used to fail with "not reachable". The running device applies it from the Mesh when it is back. Only when the host is known to be away
      // (host-offline / connecting): a "no answer" may mean it WAS applied there, so that one still says so and nothing is written twice.
      const w = watchedCall(sessionId, 'session:set-note', { note: String(note ?? '') }, async (r) => {
        if ((r === 'host-offline' || r === 'connecting') && String(note ?? '').length <= 8000 && await meshChatFor(sessionId)) return (await mirrorToControlLog({}, sessionId, { setting: { field: 'note', value: String(note ?? '') } })) ?? { ok: true as const };
        return { ok: false as const, error: watchFailureText(r) };
      }); if (w) return w as any;
      const { sessionIdMap, nativeHost } = ops();
      const resolved = sessionIdMap.get(sessionId) || sessionId;
      const text = String(note ?? '');
      if (text.length > 8000) return { ok: false as const, error: 'note exceeds 8000 characters' };
      try {
        if (ops().canWriteStoreRecord(sessionId)) {
          const res = await noteSessionNote(resolved, text, nativeHost.isNativeSessionId(resolved));
          if (!res.ok) return { ok: false as const, error: SAVE_REFUSED };
        }
        announceMeta(resolved, { note: text });
        // WHY the note goes to the Mesh too (2026-12-18): notes used to travel only with the old Personal-folder sync, which the Mesh switch-over stops. A chat the Mesh does not know is skipped.
        return (await mirrorToControlLog({ peer: ctx.peer }, sessionId, { setting: { field: 'note', value: text } })) ?? { ok: true as const };
      } catch (e: any) { return { ok: false as const, error: e?.message || String(e) }; }
    },
  }),
  // A live or past session's applied tags + note (session:browse excludes live sessions, so the in-session
  // tag chip reads here).
  defineChannel({
    name: IPC.SESSION_GET_META, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId }) => {
      // WHY: a chat this window only WATCHES has no record here (its id is the other device's); reading the local store showed pin / complete / tags as off. The device running it answers instead.
      // A failed ask is the existing "could not be read" answer (the editor greys out with the reason), never a quiet "off".
      const w = watchedCall(sessionId, 'session:get-meta', {}, (r) => ({ tags: [], note: '', supported: true, unreadable: watchFailureText(r) })); if (w) return w as any;
      const store = getConversationStore();
      const resolved = ops().sessionIdMap.get(sessionId) || sessionId;
      // `unreadable` (a missing store or a failed read) is not "none": the close prompt once showed "No
      // note" for a conversation that had one and used that blank as the baseline for a note write. A
      // record that is simply absent is still a real "none".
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
  // get/set are the Assistant-settings preference; title/rename are per-conversation name ownership, and
  // `sessionId` may be a live desktop id or a saved conversation id. ONE implementation (built in
  // registerIpcHandlers) so a phone's rename cannot bypass a gate the computer's path enforces.
  defineChannel({ name: IPC.SESSION_NAMING_GET, kind: 'handle', handler: () => ops().naming.get() as any }),
  defineChannel({ name: IPC.SESSION_NAMING_SET, kind: 'handle', handler: ({ value }) => ops().naming.set(value) as any }),
  defineChannel({ name: IPC.SESSION_NAMING_TITLE, kind: 'handle', handler: ({ sessionId, fallback }) => ops().naming.title(String(sessionId ?? ''), String(fallback ?? '')) as any }),
  defineChannel({ name: IPC.SESSION_NAMING_RENAME, kind: 'handle', peerAllowed: true, scope: 'session', handler: async ({ sessionId, title }, ctx) => {
    // Destin, watching deck W-13, 2026-12-07: full parity. Renaming a watched chat renames it on the device running it (which tells every device through the control log); this device keeps no record of its own.
    const w = watchedCall(sessionId, 'session-naming:rename', { title: String(title ?? '') }, (r) => ({ ok: false as const, error: watchFailureText(r) }));
    if (w) { const out = await w as { ok?: boolean; name?: string }; if (out?.ok && typeof out.name === 'string') remoteChats()?.noteRenamed(String(sessionId), out.name); return out as any; }
    const out = await ops().naming.rename(String(sessionId ?? ''), String(title ?? '')) as { ok?: boolean; name?: string };
    if (out?.ok && typeof out.name === 'string') { const failed = await mirrorToControlLog(ctx, String(sessionId ?? ''), { rename: out.name }); if (failed) return failed as any; }
    return out as any;
  } }),
  // Your titles for Claude Code's session codes (deck cc-workflows-messaging A-7): read-only, so a phone may ask too.
  defineChannel({
    name: IPC.SESSION_PEER_TITLES, kind: 'handle',
    handler: () => { const o = ops(); return loadPeerTitles(o.sessionManager.listSessions(), o.sessionIdMap); },
  }),
  // Stop one running workflow (deck cc-workflows-messaging A-6, C-2, C-3). Driven HERE, on the computer, so a phone's Stop
  // works the same and its keys cannot mix with another device's: the one-device menu lock is held for the whole drive.
  defineChannel({
    name: IPC.SESSION_WORKFLOW_STOP, kind: 'handle',
    handler: async ({ sessionId, name }) => {
      const o = ops();
      const id = String(sessionId ?? '');
      if (!o.screens?.hasTerminal(id) || o.screens.queueInputBlock(id) !== null) return { ok: false as const, reason: 'busy' as const };
      const holder = 'workflow-stop';
      if (!menuAnswerLock.acquire(id, holder)) return { ok: false as const, reason: 'busy' as const };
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
      }
    },
  }),

  // ── Welcome back (the computer's own screen) ─────────────────────────────────
  // A phone never shows it, so it is told "nothing to offer" without the handler running.
  defineChannel({
    name: IPC.SESSION_REOPEN_LIST, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: [] },
    handler: async () => {
      const store = ops().welcomeBackStore;
      if (!store) return [];
      await store.ready;
      return store.offerEntries();
    },
  }),
  defineChannel({
    name: IPC.SESSION_FORGET_REOPEN, kind: 'handle', desktopOnly: true, refusal: { kind: 'reply', payload: { ok: true } },
    handler: async ({ ids }) => {
      const store = ops().welcomeBackStore;
      if (!store) return { ok: true };
      await store.ready;
      store.forget(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []);
      return { ok: true };
    },
  }),
];

/** Entries whose handler never reads the bound ops, so they have nothing to wait for. */
const NEEDS_NO_BIND = new Set<string>([IPC.SESSION_HISTORY, IPC.READ_TRANSCRIPT_META, IPC.SESSION_SWITCH, IPC.TRANSCRIPT_PAGE]);

/** Every other entry, made to wait for the bind when called before it (see untilBound). WHY the bound path
 *  calls the handler directly with no await: session:create must claim its window before its first await. */
export const sessionChannels: MainChannelDef[] = sessionEntries.map((def) => NEEDS_NO_BIND.has(def.name) ? def : ({
  ...def,
  handler: (payload: any, ctx: any) => (boundOps ? def.handler(payload, ctx) : untilBound().then(() => {
    // WHY (2026-09-30 one-core R3-6, R3-5 review): a phone that asked during the boot wait and then
    // disconnected must not have its request run afterwards (a session create would make a session nobody
    // asked to see). Its reply would be dropped anyway, so skip the work.
    if (ctx?.isConnected && !ctx.isConnected()) return undefined;
    return def.handler(payload, ctx);
  })),
}));
