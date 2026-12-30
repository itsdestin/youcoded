// mesh-remote-chats.ts — a window that SHOWS a chat running on another device (design 5.5 "Watching: session router and proxy", 2.1).
//
// WHAT THIS IS: the app side of a mesh `SessionProxy` (mesh/watch/proxy.ts). A proxy is filled once with the same answer `session:open` gives and then receives pushes in
// the same `{type, payload}` shape; this file makes a WINDOW treat it like a session of its own, through the SAME channels and reducers a local session uses:
//   - `session:open` for the chat's id is answered from the proxy's fill (ipc/session.ts asks `owns()` first), with the same audience hold the local path uses, so the answer
//     and the live stream never overlap or leave a gap (audience-fill.ts);
//   - the proxy's pushes reach the window as the ordinary push channels (`transcript:event`, `hook:event`, ...), so the chat reducer cannot tell them from a local session's;
//   - typed text, stop and permission answers from that window go to the proxy (`control()`, `respond()`), which signs them to the host;
//   - the proxy's state (connecting / live / host-offline / ...) reaches the window as DATA on one typed channel (`session:watch-state`). Nothing draws it yet.
//
// THE CHAT'S ID IN THE WINDOW is the HOST app's own session id (the snapshot names it, OpenReply.hostSessionId): every event inside the snapshot and the live stream already carries
// that id, so nothing is rewritten. A host session id is a random id, so a clash with a local session is refused by name (`id-clash`) rather than silently mixed.
//
// SWITCHED OFF BY DEFAULT: nothing here runs until the mesh test-control route (or a later screen) calls `show()`. Electron-free: every outward delivery is injected.
import type { MeshWatchTerminalResult } from '../shared/mesh-watch-types';
import { IPC } from '../shared/backend-contract';
import type { SessionInfo, TranscriptPageResult } from '../shared/types';
import type { OpenReply, Push } from '../shared/session-open-types';
import type { ClaudeControlRequest, ClaudeControlResult } from '../shared/claude-control-types';
import type { ConversationQueueAction, ConversationQueueReply } from '../shared/conversation-queue-channel-types';
import type { MeshUnsentRow } from '../shared/mesh-devices-types';
import type { QueuedItem } from '../shared/session-live-types';
import type { NativeSendResult } from '../shared/types';
import type { SendOutcomesReply } from '../shared/send-outcome-types';
import { WATCH_CALLS, type MeshWatchCallResult } from '../shared/mesh-watch-types';
import { PROMPT_REFUSAL_COPY, type PromptAnswerRequest, type PromptAnswerResult, type PromptRefusal } from '../shared/prompt-answer-types';
import type { AudienceFills } from './audience-fill';
import type { ProxyState, SessionProxy } from './mesh/watch/proxy';
import { phoneCannotRun, meshKindOf } from '../shared/mesh-chat-kind';

/** What a window is told about a watched chat's connection. DATA only (the screens that draw it come from approved designs later). */
export interface WatchStateEvent {
  sessionId: string;
  /** The chat's host device (hex id) and its version id (hex): what a "hosted on <device>" chip and a re-point need. */
  hostDevice: string;
  version: string;
  /** The chat watched: what this device's copy of its files is asked for. */
  chatId?: string;
  state: ProxyState;
  /** Destin, watching deck W-13, 2026-12-07: full parity. Send ids the host confirmed AFTER this device had given up waiting (a slow answer): the text that was put back in the box for them is already delivered. Absent on every ordinary state change. */
  lateDelivered?: string[];
  /** ONE-OFF: sends that were typed in the chat's previous watch and never confirmed, when that watch was replaced by a re-point. The screen shows them in doubt (the "did not confirm" strip); nothing is resent. */
  inDoubt?: string[];
  /** A fire-and-forget control (stop, retry, continue, end a command, remove / send-now a waiting message) the host did not take, with the host's or the link's own word. One-off: it is not part of the state. */
  refused?: { what: string; reason: string };
  /** Destin, watching deck W-13: full parity. The chat's OWN numbers as the device running it reads them (context %, usage windows, git branch, session stats). Absent until the first set has arrived: a screen never shows this device's numbers for this chat. */
  status?: Record<string, unknown>;
  /** True for a chat this device cannot run (an Antigravity chat on a phone): no "Continue here". */
  stays?: true;
}

export interface RemoteChatsDeps {
  fills: Pick<AudienceFills, 'begin' | 'release' | 'hold'>;
  /** Deliver `(channel, ...args)` to one window. */
  toWindow(windowId: number, channel: string, args: unknown[]): void;
  /** Set when phones can be connected: every watched chat is theirs to show too. */
  phoneView?: number;
  /** Is this id a session this device runs itself? (a watched chat must never share an id with one) */
  isLocalSession(sessionId: string): boolean;
  /** The window to show a chat in when the caller names none. */
  defaultWindowId(): number | null;
  /** Destin, watching deck W-13: full parity. Start watching another conversation of the same host (a chat's new conversation after /clear). Absent = the window cannot follow and says so. */
  watchChat?(hostDevice: string, version: string): SessionProxy;
  /** How long to wait for the new conversation's first fill (a test shortens it). */
  followFillMs?: number;
  /** The chat this version belongs to has moved to another device: show it again, in that window, on the device that runs it now (a fresh watched chat). Absent = the window keeps its "no longer open there" strip. */
  /** `replaces`: the tab the reopened chat takes the place of (its box goes with it). */
  reopen?(version: string, windowId: number, replaces?: string): Promise<{ ok: true; sessionId?: string } | { ok: false; reason: string }>;
  /** Did the person end this chat on some device ('complete': marked complete; 'deleted': deleted)? null = no, or not known. Ended chats close in every window (Destin, questions-4 Q-6). */
  chatEnded?(sessionId: string, version: string): Promise<'complete' | 'deleted' | null>;
  /** The chat (`runtime:id`) a watched version belongs to, or null. WHY: a watched tab is filed under the RUNNING device's session id, which is not the chat's own id for a Claude Code chat, so "which tab shows this chat" has to go through the version. */
  chatOfVersion?(version: string): string | null;
  /** A line for the app log at INFO (ids and words only, never chat text): why a close was acted on or ignored. */
  info?(line: string): void;
  /** Test seam: how often and how long apart a re-point asks (the new device's claim may reach this device a moment after the old one stops). */
  repointTries?: number; repointWaitMs?: number;
  /** Resolves when one of these windows is shown (at once if one already is, or none is a desktop window), or when `signal` aborts. Absent = always shown. WHY (reviews E5, F5): the slow looks read the chat lists on the main process; hidden windows do not need them until one is shown again, and the wait is on the window's own show/restore events, not a poll. */
  untilVisible?(windowIds: number[], signal: AbortSignal): Promise<void>;
  /** After the quick tries: how many slower tries, and how long apart (a test shortens both). */
  repointSlowTries?: number; repointSlowWaitMs?: number;
  /** A line for the app log (no message text ever goes in it). */
  log?(line: string): void;
  /** Bring this window forward, on this tab. */
  focusTab?(windowId: number, sessionId: string): void;
  /** A tab shows a chat, or has stopped: the list of chats to reopen at the next launch (welcome-back-store.ts) follows. Quitting closes nothing, so those stay listed. */
  viewOpened?(sessionId: string, chatId: string, provider: 'claude' | 'native' | 'antigravity', instance?: string): void;
  viewClosed?(sessionId: string): void;
}

export type ShowResult =
  | { ok: true; sessionId: string; windowId: number; info: SessionInfo }
  /** `sessionId`: on `id-clash`, the tab that already shows this chat. */
  | { ok: false; reason: string; sessionId?: string };

/** Most pushes kept since the last fill (for a window that opens later). More than this and the chat is refilled from the host instead of guessing. */
const MAX_SINCE = 5000;
/** The answers that mean the other device took a message, by what was sent. */
const TAKEN: Record<'queue' | 'native' | 'control', string[]> = { queue: ['queued'], native: ['sent', 'queued'], control: ['accepted'] };

interface Entry {
  proxy: SessionProxy;
  /** This window's tab id: the session that ran the chat when the watch opened. */
  sessionId: string;
  /** The session that runs it now on that device (`asTab`). */
  hostSessionId: string;
  hostDevice: string;
  version: string;
  info: SessionInfo;
  /** The newest fill from the host, and every push since it: together exactly what a window that opens NOW needs. null while a refill is in flight. */
  latest: Extract<OpenReply, { ok: true }> | null;
  since: Push[];
  windows: Set<number>;
  filled: boolean;
  /** Permission asks still waiting, so an answer typed in a window finds its chat (the answer names only the request). */
  asks: Set<string>;
  /** Sends whose answer never came, by the call id: a late confirmation names the send it belongs to. Bounded. */
  unconfirmed: Map<string, { sendId: string; kind: 'queue' | 'native' | 'control' }>;
  /** Set while the window moves to the chat's NEW conversation after /clear (Destin, watching deck W-13): every call waits for it, so a message typed right after goes to the new chat. */
  following: Promise<void> | null;
  /** A re-point to the chat's new device is in progress. */
  repointing?: boolean;
  /** Aborted when the entry is closed, so a re-point waiting for a window to be shown ends with it. */
  ended?: AbortController;
  /** A re-point gave up: this entry is stale (the chat runs elsewhere under another id), so it must never look live. */
  repointFailed?: boolean;
  /** The newest numbers the host sent for this chat, or null before the first. */
  status: Record<string, unknown> | null;
  /** The messages the running computer last said are waiting there. Kept after it goes quiet: they may be all that is left of them. */
  waiting: MeshUnsentRow[];
  off: () => void;
}

const idOfAsk = (p: unknown): string | undefined => {
  const id = (p as { payload?: { _requestId?: unknown } } | null)?.payload?._requestId;
  return typeof id === 'string' ? id : undefined;
};

/** The pushes that take away every card still open in `pushes`, as the running computer would have sent them. */
function dismissals(pushes: readonly Push[], sessionId: string): Push[] {
  const open = new Map<string, Push>();
  const live = (body: object): Push => ({ type: 'session:live', payload: { sessionId, ...body } }) as Push;
  for (const p of pushes) {
    const b = p.payload as { kind?: string; type?: string; promptId?: string; prompt?: unknown; ask?: unknown } | null;
    if (p.type === 'session:live' && b) {
      if (b.kind === 'prompt-show') open.set(`p${b.promptId}`, live({ kind: 'prompt-dismiss', promptId: b.promptId }));
      else if (b.kind === 'prompt-dismiss') open.delete(`p${b.promptId}`);
      else if (b.kind === 'browser-ask') { if (b.prompt) open.set('browser', live({ kind: 'browser-ask', prompt: null })); else open.delete('browser'); }
      else if (b.kind === 'media-ask') { if (b.ask) open.set('media', live({ kind: 'media-ask', ask: null })); else open.delete('media'); }
    } else if (p.type === 'hook:event') {
      const id = idOfAsk(b);
      if (id && b?.type === 'PermissionRequest') open.set(`a${id}`, { type: 'hook:event', payload: { type: 'PermissionExpired', sessionId, payload: { _requestId: id }, timestamp: Date.now() } } as Push);
      else if (id && (b?.type === 'PermissionResolved' || b?.type === 'PermissionExpired')) open.delete(`a${id}`);
    }
  }
  return [...open.values()];
}

/** The words a refused or unconfirmed typed line gets. The `reason` itself travels too (WatchNotSent), so a screen can say it its own way later. */
function notSentMessage(reason: string): string {
  switch (reason) {
    case 'host-offline': case 'connecting': return 'The device running this chat is not reachable right now.';
    case 'no-answer': return 'The device running this chat did not confirm it got your message.';
    case 'too-big': return 'That message is too long to send to the other device. Shorten it, or send it in parts. Your words are still in the box.';
    case 'attachment-refused': return 'A file in your message is not one the other device can take (it must be a file you sent to it or one in that chat\'s project). Your message was not sent.';
    case 'mention-refused': return 'An @file in your message points outside that chat\'s project, or at a private file. Your message was not sent.';
    case 'busy': return 'The other device is busy receiving files. Try again in a moment.';
    case 'update-needed': return 'This app is older than the device running this chat. Update it to type here.';
    default: return `Your message was not sent (${reason}).`;
  }
}

/** What a chip says when an upload to the other device did not finish (the reason itself travels too). */
function uploadMessage(reason: string): string {
  switch (reason) {
    case 'too-big': return 'That file is over 25 MB, the most that can be sent to the other device. Attach a smaller one.';
    case 'upload-refused': return 'The other device has no room for attachments right now. Try again in a little while.';
    case 'too-many-uploads': return 'Two files are already being sent. Try again when one finishes.';
    case 'empty': return 'That file is empty.';
    case 'checksum': return 'The file did not arrive intact. Try again.';
    default: return notSentMessage(reason).replace('Your message was not sent', 'Your file was not sent');
  }
}

/** The "window" that stands for every phone showing this device's chats. Window ids are positive, so 0 is free. */
export const PHONE_VIEW = 0;

/**
 * The running device's session id rewritten to this window's tab id, wherever a fill or a push names it. WHY: the device running a chat may start it
 * again under another session id at any time, and the tab (its box, its waiting sends, its place on screen) is a view of the CHAT, so it keeps its id.
 */
function asTab<T>(value: T, from: string, to: string): T {
  if (from === to) return value;
  if (Array.isArray(value)) return value.map((v) => asTab(v, from, to)) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v === from && /sessionid$/i.test(k) ? to : asTab(v, from, to)])) as T;
}

/** What a phone is sent for one thing a window would be sent about a watched chat. */
export function phoneMessages(channel: string, args: unknown[]): Array<{ type: string; payload: unknown }> {
  const [a, b, c] = args as [any, any, any];
  if (channel === IPC.SESSION_REPLACED) return [{ type: channel, payload: { oldId: a, newId: b, ...(c ? { chatId: c } : {}) } }];
  if (channel === IPC.SESSION_DESTROYED) return [{ type: channel, payload: { sessionId: a, exitCode: b } }];
  if (channel === IPC.SESSION_REFILL) return [{ type: channel, payload: { sessionId: a } }];
  if (channel === IPC.SESSION_RENAMED) return [{ type: channel, payload: { sessionId: a, name: b } }];
  if (channel === IPC.SESSION_META_CHANGED) return [{ type: channel, payload: { sessionId: a, ...b } }];
  return [{ type: channel, payload: a }];
}

export class RemoteChats {
  readonly #d: RemoteChatsDeps;
  readonly #by = new Map<string, Entry>();
  constructor(d: RemoteChatsDeps) { this.#d = d; }

  /** Is this id a chat this device only watches? */
  owns(sessionId: string): boolean { return this.#by.has(sessionId); }
  stateOf(sessionId: string): WatchStateEvent | null { const e = this.#by.get(sessionId); return e ? this.event(e) : null; }

  /**
   * Show a chat that runs on another device in a window: waits for the host's first fill, then announces the chat to the window as an ordinary new session. Fails by name
   * when the host will not serve it (not hosted, gone, too old, unreachable) and closes the proxy so nothing keeps listening.
   */
  async show(proxy: SessionProxy, o: { windowId?: number; name?: string; cwd?: string; provider?: 'claude' | 'native' | 'antigravity'; replacesTab?: string; /** asked once the device answered: false = the open is no longer wanted */ stillWanted?: () => boolean; /** a tab open at quit: with its computer off it is put back under `tab`, filled from the copy stored here */ restored?: { tab: string; place: number; instance?: string; page: () => Promise<TranscriptPageResult | null> } } = {}): Promise<ShowResult> {
    const windowId = o.windowId ?? this.#d.defaultWindowId();
    if (windowId == null) { proxy.close(); return { ok: false, reason: 'no-window' }; }
    // WHY first (one tab per chat): the watching client hands out the SAME proxy for a version it already watches. A second show of it ("Open chat" and the automatic open of a moved chat racing) would wait for a fill that never comes again, and must never announce a second tab.
    // The shared proxy is NOT closed: the first tab owns it.
    for (const e of this.#by.values()) if (e.proxy === proxy) return { ok: false, reason: 'id-clash', sessionId: e.sessionId };
    const filled = await new Promise<{ reply: Extract<OpenReply, { ok: true }> } | { reason: string }>((resolve) => {
      let done = false;
      const finish = (v: { reply: Extract<OpenReply, { ok: true }> } | { reason: string }): void => { if (done) return; done = true; off(); resolve(v); };
      const off = proxy.subscribe({
        onOpen: (reply) => { if (reply.ok) finish({ reply }); },
        // a state that cannot lead to a fill without someone else acting: say so now ('connecting' and 'live' are the way in)
        onState: (s) => { if (s !== 'connecting' && s !== 'live') finish({ reason: s }); },
      });
      if (proxy.state !== 'connecting' && proxy.state !== 'live') finish({ reason: proxy.state });
    });
    // WHY looked at again after the wait: a second open of the same watch (the automatic one and the person's own) may have announced its tab meanwhile; the shared proxy is that tab's now and is not closed
    const first = [...this.#by.values()].find((e) => e.proxy === proxy);
    if (first) return { ok: false, reason: 'id-clash', sessionId: first.sessionId };
    // a chat closed there is over; a computer that is off or not running it yet is waited for by the tab itself, as for any open view
    let reply = 'reply' in filled ? filled.reply : null;
    let stored = false;
    if (!reply && o.restored && 'reason' in filled && (filled.reason === 'host-offline' || filled.reason === 'not-hosted') && !proxy.chatClosed) {
      const page = await o.restored.page().catch(() => null /* benign: the tab is shown with its state and fills when the computer is back */);
      reply = { ok: true, epoch: '', headSeq: 0, facts: { working: false }, resume: 'page', before: [], page, after: [], hostSessionId: o.restored.tab, ...(o.restored.instance ? { hostInstance: o.restored.instance } : {}) } as unknown as Extract<OpenReply, { ok: true }>;
      stored = true;
    }
    if (!reply) { proxy.close(); return { ok: false, reason: (filled as { reason: string }).reason }; }
    // WHY here: the fill can take many seconds, in which the person may close the old tab or take the chat back; a tab announced then would appear out of nowhere
    if (o.stillWanted && !o.stillWanted()) { proxy.close(); return { ok: false, reason: 'not-wanted' }; }
    const sessionId = reply.hostSessionId;
    if (!sessionId) { proxy.close(); return { ok: false, reason: 'host-did-not-name-the-session' }; }
    const chatId = this.#d.chatOfVersion?.(proxy.version) ?? undefined;
    const tab = this.#by.get(sessionId);
    // named only when it is a tab of this same chat: any other use of the id is a real clash
    if (this.#d.isLocalSession(sessionId) || tab) { proxy.close(); return { ok: false, reason: 'id-clash', ...(tab && chatId && this.#d.chatOfVersion?.(tab.version) === chatId ? { sessionId } : {}) }; }
    const info: SessionInfo = {
      id: sessionId, name: o.name ?? 'Chat on another device', cwd: o.cwd ?? '', permissionMode: 'normal' as SessionInfo['permissionMode'], skipPermissions: false,
      status: 'active', createdAt: Date.now(), provider: o.provider ?? 'claude',
      // WHY named here (not guessed later by the window): the tab this one replaces is known only to the main process; the window links the two tabs' message boxes from this, in the same step that shows the new tab
      ...(o.replacesTab ? { replacesTab: o.replacesTab } : {}),
      ...(chatId ? { chatId } : {}),
    };
    const e: Entry = { proxy, sessionId, hostSessionId: sessionId, hostDevice: proxy.hostDevice, version: proxy.version, info, latest: reply, since: [], windows: new Set([windowId, ...(this.#d.phoneView !== undefined ? [this.#d.phoneView] : [])]), filled: true, asks: new Set(), unconfirmed: new Map(), following: null, status: null, waiting: [], off: () => undefined };
    this.trackFill(e, reply);
    // The listener that feeds the window from now on. Subscribed AFTER the first fill was captured above (the proxy hands out no push before its fill), in the same tick.
    e.off = proxy.subscribe({
      onOpen: (reply) => { if (reply.ok) this.onRefill(e, reply); },
      onPush: (push) => this.onPush(e, push),
      onState: (s) => { this.sendState(e); this.afterState(e, s); },
      onLateConfirm: (callId, result) => this.onLate(e, callId, result),
      onStatus: (s) => this.onStatus(e, s),
    });
    this.#by.set(sessionId, e);
    for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_CREATED, [o.restored ? { ...info, restored: { place: o.restored.place } } : info]);
    this.sendState(e);
    this.noteView(e, reply.hostInstance);
    // the state it was restored in is not a change the listener above will be told about
    if (stored) this.afterState(e, proxy.state);
    return { ok: true, sessionId, windowId, info };
  }

  /** `session:open` for a watched chat: the newest fill plus every push since it. The caller has begun the window's hold (see ipc/session.ts); everything after this is held until the answer is out. */
  open(sessionId: string, windowId: number | undefined): OpenReply {
    const e = this.#by.get(sessionId);
    if (!e) return { ok: false, error: 'That conversation is not open on this device.', gone: true };
    if (!e.latest) return { ok: false, error: 'The device running this chat has not answered yet. Try again.' };
    if (windowId !== undefined) e.windows.add(windowId);
    this.sendState(e, windowId);
    // WHY the pushes since the fill ride in `after`: a window that opens later than the fill has not seen them, and a fill that resets the chat would otherwise lose them
    return { ...e.latest, after: [...e.latest.after, ...e.since] };
  }

  /** Typed text / stop from a window that only watches. Never retried or queued (proxy.ts): the host confirms it or the text stays in the box. */
  async control(sessionId: string, request: ClaudeControlRequest): Promise<ClaudeControlResult> {
    const e = this.#by.get(sessionId);
    if (!e) return { status: 'rejected', message: 'That conversation is not open on this device.' };
    // Destin, watching deck W-13, 2026-12-07: full parity. /model, /clear and /compact go to the device running the chat as the same closed command its own screen sends. WHY wait for `following`: right after
    // a /clear this window is still moving to the chat's NEW conversation; a message typed now must land there, never in the old one and never nowhere.
    if (e.following) await e.following.catch(() => undefined); // benign: a failed move to the new conversation is already told to the person by the /clear answer (afterClear); this wait only orders the calls
    const live = this.#by.get(sessionId); if (!live) return { status: 'rejected', message: 'That conversation is not open on this device.' };
    const r = request.kind === 'command' ? await e.proxy.call('session:claude-control', request) : request.kind === 'stop' ? await e.proxy.stopReply() : await e.proxy.sendText(request.text, request.sendId);
    if (r.state === 'sent') {
      const host = r.result as { status?: unknown; follow?: unknown } | null;
      if (!host || typeof host !== 'object' || typeof host.status !== 'string') return { status: 'unknown', message: 'The device running this chat answered in a way this app did not understand.' };
      return (await this.afterClear(e, request.kind === 'command' && request.command === 'clear', host)) as ClaudeControlResult;
    }
    if (request.kind === 'send-text') this.trackUnconfirmed(e, r, request.sendId, 'control');
    // WHY (Mesh live check: "Can't tell if /clear went through" left no trace): a command the device running the chat did not answer, or refused, is logged with its reason (words only, never the text).
    if (request.kind === 'command') this.#d.log?.(`watch command ${request.command} not confirmed (${r.reason})`);
    return { status: r.reason === 'no-answer' ? 'unknown' : 'rejected', message: notSentMessage(r.reason), notSent: { reason: r.reason, keepText: true } };
  }

  /**
   * A permission answer from a window. Returns null when no watched chat is waiting on that request (the caller then serves it as a local one), else whether the host took it.
   * The answer goes exactly as a local window would send it, "Always allow" included (owner decision, design 2.1: permission requests can be approved from any device). The host checks the
   * shape against the app's own answer list (policy.ts) and settles the first answer; a second answerer is told it is settled.
   */
  async respond(requestId: string, decision: unknown): Promise<boolean | null> {
    const e = [...this.#by.values()].find((x) => x.asks.has(requestId));
    if (!e) return null;
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return false;
    const r = await e.proxy.answerPermission(requestId, decision as Record<string, unknown>);
    if (r.state === 'sent') e.asks.delete(requestId);
    return r.state === 'sent';
  }

  // ---------------------------------------------------------------- Destin, watching deck W-13, 2026-12-07: full parity
  // Every message kind and control of a chat the host runs goes to it as a named call. NEVER to the terminal-input fallback, and never to a local session (there is none).
  /** The send id a timed-out call carried, so that a LATE confirmation can say which message it was (the text put back in the box for it is then already delivered). */
  private trackUnconfirmed(e: Entry, r: { state: string; reason?: string; callId?: string }, sendId: string | undefined, kind: 'queue' | 'native' | 'control'): void {
    if (r.state !== 'not-sent' || r.reason !== 'no-answer' || !r.callId || !sendId) return;
    e.unconfirmed.set(r.callId, { sendId, kind });
    if (e.unconfirmed.size > 50) e.unconfirmed.delete(e.unconfirmed.keys().next().value as string);
  }
  private onLate(e: Entry, callId: string, result: unknown): void {
    const u = e.unconfirmed.get(callId);
    if (!u) return;
    e.unconfirmed.delete(callId);
    // WHY the answer is read: the host answering LATE is not the same as the host TAKING the message. Only an answer that is a delivery counts; a late refusal leaves the words in the box.
    const st = (result as { status?: unknown } | null)?.status;
    if (typeof st !== 'string' || !TAKEN[u.kind].includes(st)) return;
    const ev: WatchStateEvent = { ...this.event(e), lateDelivered: [u.sendId] };
    for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_WATCH_STATE, [ev]);
  }

  /**
   * After a /clear the host starts a NEW conversation for the same running chat. Strip the host's `follow` from the answer and move this window to it BEFORE the answer is returned, so a message typed right after
   * lands in the new conversation (every call waits on `following`). If the host could not say which conversation, the clear is reported as unconfirmed and the window says so, never silently left on the old one.
   */
  private async afterClear(e: Entry, wasClear: boolean, host: { status?: unknown; follow?: unknown }): Promise<unknown> {
    const { follow, ...answer } = host;
    if (!wasClear || (answer.status !== 'accepted' && answer.status !== 'done')) return answer;
    const to = follow && typeof follow === 'object' ? (follow as { version?: unknown }).version : null;
    // WHY a line per way out (Mesh live check: a /clear once ended in "could not move" and left no trace): ids and words only, never chat text.
    if (typeof to !== 'string') { this.#d.log?.('clear follow: the device running the chat named no new conversation'); return { status: 'unknown', message: 'The chat was cleared, but this window could not move to its new conversation. Open it again from the list.' }; }
    if (!this.#d.watchChat) { this.#d.log?.('clear follow: this window cannot follow'); return { status: 'unknown', message: 'The chat was cleared, but this window could not move to its new conversation. Open it again from the list.' }; }
    // WHY two tries (Mesh live check): the first fill can be slow or the link can blink; the new conversation is known by name, so one more look is cheap and keeps the window from being left on a dead conversation. A second failure is loud (the answer below).
    const tryFollow = (): Promise<boolean> => {
      e.following = this.followTo(e, to).finally(() => { e.following = null; });
      return e.following.then(() => true, (err: unknown) => { this.#d.log?.(`clear follow: could not move to the new conversation (${err instanceof Error ? err.message : 'error'})`); return false; });
    };
    const moved = (await tryFollow()) || (this.#by.get(e.sessionId) === e && (await tryFollow()));
    return moved ? answer : { status: 'unknown', message: 'The chat was cleared, but this window could not move to its new conversation. Open it again from the list.' };
  }
  /** Fill the NEW conversation, then swap it in under the same window and chat id (the host's session id does not change on /clear), exactly as a refill does. The old conversation's proxy is closed. */
  private async followTo(e: Entry, version: string): Promise<void> {
    const next = (this.#d.watchChat as NonNullable<RemoteChatsDeps['watchChat']>)(e.hostDevice, version);
    let reply = await new Promise<Extract<OpenReply, { ok: true }>>((resolve, reject) => {
      const timer = setTimeout(() => { off(); next.close(); reject(new Error('no-fill')); }, this.#d.followFillMs ?? 15_000);
      const off = next.subscribe({
        onOpen: (r) => { if (r.ok) { clearTimeout(timer); off(); resolve(r); } },
        onState: (s) => { if (s !== 'connecting' && s !== 'live') { clearTimeout(timer); off(); next.close(); reject(new Error(s)); } },
      });
      if (next.state !== 'connecting' && next.state !== 'live') { clearTimeout(timer); off(); next.close(); reject(new Error(next.state)); }
    });
    if (reply.hostSessionId && reply.hostSessionId !== e.hostSessionId) { next.close(); throw new Error('other-session'); }
    reply = asTab(reply, e.hostSessionId, e.sessionId);
    const old = e.proxy; e.off(); old.close();
    // the numbers shown were the OLD conversation's (context %, branch, stats): drop them until the host sends this one's
    e.status = null;
    e.repointFailed = false; e.proxy = next; e.version = next.version; e.latest = reply; e.since = []; e.filled = true;
    this.noteView(e, reply.hostInstance);
    this.trackFill(e, reply);
    e.off = next.subscribe({ onOpen: (r) => { if (r.ok) this.onRefill(e, r); }, onPush: (p) => this.onPush(e, p), onState: (s) => { this.sendState(e); this.afterState(e, s); }, onLateConfirm: (id, res) => this.onLate(e, id, res), onStatus: (s) => this.onStatus(e, s) });
    for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_REFILL, [e.sessionId]);
    this.sendState(e);
  }

  /**
   * The device running a watched chat said "not mine any more" (the chat was moved). Show the chat again where it runs now, in the same window. WHY a fresh watched chat and not a swap inside this one:
   * the new device's session has its own id, and every event names it. WHY the old one is closed only AFTER the new one opens: a window that cannot reach the new device keeps its "no longer open there" strip
   * instead of losing the tab. WHY nothing of the old one carries over: its numbers (context, branch, usage) belong to the old device, and the new entry starts with none until the new device sends its own.
   */
  /**
   * What a watched chat does when its device stops serving it. WHY the chat's fate is asked FIRST (Destin: "if the conversation closed on phone (intentionally), it should be closed in this window too"):
   * a chat the person marked complete or deleted closes here exactly as a tab closed by hand does (SESSION_DESTROYED); only a chat that was NOT ended keeps its tab, with the strip and "Continue here".
   * 'not-hosted' = the chat moved to another device: it is re-pointed there silently (repoint). 'gone' = the same device no longer has it open: nothing to re-point to, so the strip stays.
   */
  private afterState(e: Entry, s: string): void {
    if (s !== 'not-hosted' && s !== 'gone') return;
    if (e.proxy.chatClosed) { this.#d.info?.('close: closed the tab (the device running the chat says this one was closed)'); this.close(e.sessionId); return; }
    void (async () => {
      if (await this.closeIfEnded(e)) return;
      if (s === 'not-hosted') await this.repoint(e);
    })();
  }
  /** Close the window's tab when the person ended this chat. A lookup that fails or cannot tell leaves the tab alone (a loud strip is better than a wrongly closed tab). */
  private async closeIfEnded(e: Entry): Promise<boolean> {
    if (!this.#d.chatEnded || this.#by.get(e.sessionId) !== e) return false;
    let ended: 'complete' | 'deleted' | null;
    try { ended = await this.#d.chatEnded(e.sessionId, e.version); } catch (err) { this.#d.log?.(`watch end check failed (${err instanceof Error ? err.message : 'error'})`); return false; }
    if (!ended || this.#by.get(e.sessionId) !== e) return false;
    this.#d.log?.(`watch closed: the chat was ${ended}`);
    this.close(e.sessionId);
    return true;
  }
  private async repoint(e: Entry): Promise<void> {
    const reopen = this.#d.reopen; const w = [...e.windows][0];
    if (!reopen || w === undefined || e.repointing) return;
    e.repointing = true;
    try {
      // WHY a slow second phase (Mesh live check: after the other device restarted, one open tab stayed dead for good while another came back by itself): the device is
      // often back BEFORE the person has resumed the chat on it, so the first few quick looks all say "not open there" and used to end the watching for good. The window now says "not connected" after the quick
      // looks (as before) but keeps looking every few seconds, so the tab comes back whenever the chat is resumed there, whether it resumes under the same conversation or a new one.
      let lastReason = ''; const since = Date.now();
      const fast = this.#d.repointTries ?? 6; const total = fast + (this.#d.repointSlowTries ?? 60);
      for (let i = 0; i < total; i++) {
        if (this.#by.get(e.sessionId) !== e) return;   // closed meanwhile
        if (i === fast) this.giveUpRepoint(e, 'tries-used-up');   // say so once; keep looking below
        // WHY the slow looks wait while the window is hidden (review E5) and do not use up their tries meanwhile: nothing is lost, the tab only comes back when it is looked at
        if (i >= fast && this.#d.untilVisible) { e.ended ??= new AbortController(); await this.#d.untilVisible([...e.windows], e.ended.signal); if (this.#by.get(e.sessionId) !== e) return; }
        const r = await reopen(e.version, w, e.sessionId);
        if (!r.ok && r.reason === 'closed') { this.#d.info?.('watch re-point: the chat was closed there, closing the tab'); this.close(e.sessionId); return; }
        if (r.ok) {
          // WHY (review fix): closing the old watch used to throw away the sends typed here that the device never confirmed, so a message in doubt just vanished. They are handed to the
          // re-opened watch as "in doubt" (shown with the existing "did not confirm" strip). Never resent: the person decides.
          // WHY the old watch is ended and one turn of the event loop is given BEFORE the list is read: a line typed here that is still waiting for its answer is only settled (as "no answer") when the
          // watch ends, and the send's own code records it as in doubt a moment later. Reading the list first would miss it and the line would be shown as plain "not sent" (a resend then delivers it twice).
          e.off(); e.proxy.close(); await new Promise<void>((res) => setImmediate(res));
          const inDoubt = [...e.unconfirmed.values()].map((u) => u.sendId);
          const next = [...this.#by.values()].find((x) => x !== e && x.version === e.version);
          this.close(e.sessionId, r.sessionId === e.sessionId ? undefined : r.sessionId);
          if (inDoubt.length) {
            if (next) { const ev: WatchStateEvent = { ...this.event(next), inDoubt }; for (const nw of next.windows) this.#d.toWindow(nw, IPC.SESSION_WATCH_STATE, [ev]); }
            else this.#d.log?.(`watch re-point: ${inDoubt.length} unconfirmed send(s) could not be handed to the re-opened chat`);
          }
          return;
        }
        // these three cannot change by waiting: this device now runs it (its own flow handles that), nothing to show, or the mesh is off
        if (r.reason === 'runs-here' || r.reason === 'no-such-chat' || r.reason === 'not-available') { this.#d.info?.(`watch re-point: answered after ${Date.now() - since} ms`); this.giveUpRepoint(e, r.reason); return; }
        // WHY the reason is logged when it changes (Mesh live check: a tab that never came back left no trace of why): words only, once per distinct reason.
        if (r.reason !== lastReason) { lastReason = r.reason; this.#d.log?.(`watch re-point: not yet (${r.reason})`); }
        await new Promise((res) => setTimeout(res, i < fast ? (this.#d.repointWaitMs ?? 800) : (this.#d.repointSlowWaitMs ?? 10_000)));
      }
      this.giveUpRepoint(e, 'tries-used-up-for-good');
    } finally { e.repointing = false; }
  }
  /** WHY (review fix): giving up used to be silent, and when the trigger was a refill under a new conversation id the view kept looking live. Now it is logged and shown as "not connected". */
  private giveUpRepoint(e: Entry, reason: string): void {
    if (this.#by.get(e.sessionId) !== e) return;
    e.repointFailed = true;
    this.#d.log?.(`watch re-point gave up (${reason})`);
    this.sendState(e);
  }

  /** A Claude Code chat's queue action (send, stop, remove, send-now, edit). The answer is always one the renderer can act on: NEVER `unavailable` (that word makes the renderer type into the terminal instead). */
  async queueAction(sessionId: string, action: ConversationQueueAction): Promise<ConversationQueueReply> {
    const e = this.#by.get(sessionId);
    if (!e) return { status: 'rejected', message: 'That conversation is not open on this device.' };
    if (e.following) await e.following.catch(() => undefined);   // right after a /clear the window is moving to the new conversation: a message typed now goes THERE // benign: a failed move to the new conversation is already told to the person by the /clear answer (afterClear); this wait only orders the calls
    const r = await e.proxy.queueAction(action);
if (r.state === 'sent') {
      const host = r.result as { status?: unknown } | null;
      if (host && typeof host === 'object' && typeof host.status === 'string') {
        if (action.kind === 'clear') return (await this.afterClear(e, true, host as { status?: unknown; follow?: unknown })) as ConversationQueueReply;
        // WHY: "unavailable" from the host means its queue is not set up for this chat; the watcher must not answer that by typing raw keys, so it is a named refusal here
        if (host.status === 'unavailable') return { status: 'rejected', message: 'The device running this chat cannot take messages right now.', notSent: { reason: 'host-unavailable', keepText: true } };
        // (a queue not ready yet because of the start this view caused: the screen follows the start instead of its short wait)
        return (e.proxy.starting && (host as { retryable?: unknown }).retryable ? { ...host, starting: true } : host) as ConversationQueueReply;
      }
      return { status: 'unknown', message: 'The device running this chat answered in a way this app did not understand.' };
    }
    if (action.kind === 'enqueue') this.trackUnconfirmed(e, r, action.payload.sendId, 'queue');
    else if (action.kind === 'clear') this.#d.log?.(`watch clear not confirmed (${r.reason})`);   // WHY: same as for typed commands above
    const notSent = { reason: r.reason, keepText: true as const };
    if (r.reason === 'no-answer') return { status: 'unknown', message: notSentMessage(r.reason), notSent };
    return { status: 'rejected', message: notSentMessage(r.reason), notSent, ...(['connecting', 'stale', 'host-restarted'].includes(r.reason) ? { retryable: true } : {}) };
  }

  /** A native chat's message. A refusal is a `failed` answer (the text stays in the box); a call that got no answer THROWS, which the screen treats as "not sure": it asks the host's record (sendOutcomes) and never resends by itself. */
  async nativeSend(sessionId: string, text: string, attachments: string[], sendId: string): Promise<NativeSendResult> {
    const e = this.#by.get(sessionId);
    if (!e) return { status: 'failed', reason: 'not-live' };
    if (e.following) await e.following.catch(() => undefined); // benign: a failed move to the new conversation is already told to the person by the /clear answer (afterClear); this wait only orders the calls
    const r = await e.proxy.nativeSend(text, attachments, sendId);
    if (r.state === 'sent') {
      const host = r.result as { status?: unknown } | null;
      if (host && typeof host === 'object' && (host.status === 'sent' || host.status === 'queued' || host.status === 'failed')) return host as NativeSendResult;
      throw new Error('The device running this chat answered in a way this app did not understand.');
    }
    if (r.reason === 'no-answer') { this.trackUnconfirmed(e, r, sendId, 'native'); throw new Error(notSentMessage(r.reason)); }
    return { status: 'failed', reason: r.reason === 'too-big' ? 'too-big' : r.reason === 'attachment-refused' || r.reason === 'mention-refused' ? 'not-allowed' : 'not-reachable' };
  }

  /** Fire-and-forget controls of a native chat (stop, retry, continue) and the Bash card's end button. A refusal reaches the window as data (`refused`), so the screen can say so instead of doing nothing. */
  async nativeControl(sessionId: string, what: 'stop' | 'retry' | 'continue' | 'kill-shell' | 'queue-remove' | 'queue-send-now', payload: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: unknown; reason?: string }> {
    const e = this.#by.get(sessionId);
    if (!e) return { ok: false, reason: 'not-open' };
    if (e.following) await e.following.catch(() => undefined); // benign: a failed move to the new conversation is already told to the person by the /clear answer (afterClear); this wait only orders the calls
    const channel = { stop: 'native:interrupt', retry: 'native:retry', continue: 'native:continue-turn', 'kill-shell': 'native:kill-shell', 'queue-remove': 'native:queue-remove', 'queue-send-now': 'native:queue-send-now' }[what];
    const r = await e.proxy.call(channel, payload);
    if (r.state === 'sent') return { ok: true, result: r.result };
    // WHY a pushed refusal: these calls have no answer the screen waits on (a stop is a button press), so a refusal or silence is told to every window showing the chat
    for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_WATCH_STATE, [{ ...this.event(e), refused: { what, reason: r.reason } } satisfies WatchStateEvent]);
    return { ok: false, reason: r.reason };
  }

  /** Destin, watching deck W-13: full parity. A read-only question for the device running the chat (its plan menu, its models). Only the named reads (shared/mesh-watch-types.ts) go; nothing else is asked through here. */
  async call(sessionId: string, name: string, payload: unknown): Promise<MeshWatchCallResult> {
    const e = this.#by.get(sessionId);
    if (!e) return { ok: false, reason: 'not-open' };
    if (!(WATCH_CALLS as readonly string[]).includes(name)) return { ok: false, reason: 'not-a-call' };
    const r = await e.proxy.call(name, payload ?? {});
    return r.state === 'sent' ? { ok: true, result: r.result } : { ok: false, reason: r.reason };
  }

  /** Destin, watching deck W-13: full parity. A question card / plan menu / question answered from this window: the pick goes to the device running the chat, which does the typing. A refusal is data the card shows (never a quiet nothing). */
  async promptAnswer(sessionId: string, request: PromptAnswerRequest): Promise<PromptAnswerResult> {
    const e = this.#by.get(sessionId);
    if (!e) return { status: 'refused', reason: 'menu-gone', message: PROMPT_REFUSAL_COPY['menu-gone'] };
    const r = await e.proxy.call('prompt:answer', { request });
    if (r.state === 'sent') {
      const host = r.result as { status?: unknown; reason?: unknown } | null;
      if (host && host.status === 'done') return { status: 'done' };
      if (host && host.status === 'refused' && typeof host.reason === 'string' && host.reason in PROMPT_REFUSAL_COPY) return { status: 'refused', reason: host.reason as PromptRefusal, message: PROMPT_REFUSAL_COPY[host.reason as PromptRefusal] };
      return { status: 'refused', reason: 'unreachable', message: 'The device running this chat answered in a way this app did not understand.' };
    }
    // 'settled': another device answered a moment ago, 'no-answer': the host may still have taken it (the card settles when its resolution arrives)
    if (r.reason === 'no-answer') return { status: 'refused', reason: 'not-taken', message: notSentMessage(r.reason) };
    return { status: 'refused', reason: 'unreachable', message: notSentMessage(r.reason) };
  }

  /** Destin, watching deck W-13: full parity. ANY named call the host allows for a chat this window watches (model, mode, commands, flags, helper agents ...). The host decides whether the name is on its list;
   *  an unlisted one comes back refused. A refusal is data the screen can show, never a quiet nothing. */
  async hostCall(sessionId: string, channel: string, payload: Record<string, unknown> = {}): Promise<{ ok: true; result: unknown } | { ok: false; reason: string }> {
    const e = this.#by.get(sessionId);
    if (!e) return { ok: false, reason: 'not-open' };
    if (e.following) await e.following.catch(() => undefined); // benign: a failed move to the new conversation is already told to the person by the /clear answer (afterClear); this wait only orders the calls
    const r = await e.proxy.call(channel, payload);
    if (r.state !== 'sent') return { ok: false, reason: r.reason };
    // a native chat's clear that gave the chat a NEW id: move to it before answering (so what is typed next lands in the new chat), as after /clear on a Claude Code chat
    if (channel === 'native:clear' && r.result && typeof r.result === 'object' && 'follow' in (r.result as object)) {
      const { follow, ...answer } = r.result as { follow?: unknown };
      const moved = await this.afterClear(e, true, { status: 'done', follow }) as { status?: string };
      // not moved = loud: the clear happened, but typing here would go to the old chat
      return moved.status === 'unknown' ? { ok: false, reason: 'follow-failed' } : { ok: true, result: answer };
    }
    return { ok: true, result: r.result };
  }

  /** "Did the host get these sends?" for sends whose answer was lost: the host's own record answers. No answer = nothing is known ('unknown'), which the screen already treats as "keep the note". */
  async sendOutcomes(sessionId: string, ids: string[], epoch?: string): Promise<SendOutcomesReply> {
    const unknown = (): SendOutcomesReply => ({ epoch: null, outcomes: Object.fromEntries(ids.map((i) => [i, 'unknown' as const])) });
    const e = this.#by.get(sessionId);
    if (!e) return unknown();
    const r = await e.proxy.call('session:send-outcomes', { ids, ...(epoch ? { epoch } : {}) });
    const v = r.state === 'sent' ? (r.result as SendOutcomesReply | null) : null;
    return v && typeof v === 'object' && v.outcomes && typeof v.outcomes === 'object' ? v : unknown();
  }

  /** Upload a file (or pasted picture) to the device running the chat; answers the path ON THAT DEVICE, which is what the message must name. A refusal is a sentence the chip can show; nothing is half-uploaded. */
  async upload(sessionId: string, name: string, bytes: Buffer): Promise<{ ok: true; path: string } | { ok: false; reason: string; message: string }> {
    const e = this.#by.get(sessionId);
    if (!e) return { ok: false, reason: 'not-open', message: 'That conversation is not open on this device.' };
    const r = await e.proxy.uploadFile(name, bytes);
    if (r.state === 'sent') return { ok: true, path: r.path };
    return { ok: false, reason: r.reason, message: uploadMessage(r.reason) };
  }

  /** The look-only terminal of a watched chat: asked again and again while the view is visible (the asking is what keeps it coming). */
  terminal(sessionId: string, on: boolean, since: number | null, cols?: number): MeshWatchTerminalResult {
    const e = this.#by.get(sessionId);
    if (!e) return { ok: false, reason: 'none' };
    const got = e.proxy.terminal(on, cols);
    if (got === 'old' || got === 'offline') return { ok: false, reason: got };
    return { ok: true, rev: got.rev, ...(got.screen && got.rev !== since ? { screen: got.screen } : {}) };
  }

  /** A computer left the group: nobody can answer what its chats were asking, so those cards go. The tab and its history stay. */
  dropCardsOf(device: string): void {
    for (const e of this.#by.values()) {
      if (e.hostDevice !== device) continue;
      for (const push of dismissals([...(e.latest?.before ?? []), ...(e.latest?.after ?? []), ...e.since], e.sessionId)) this.onPush(e, push);
    }
  }

  /** Is a watched chat waiting on this permission request? */
  hasAsk(requestId: string): boolean { for (const e of this.#by.values()) if (e.asks.has(requestId)) return true; return false; }

  /** The name of a watched chat was changed from this window (the running device took it): the window's own copy follows, as a local rename's push does. */
  noteRenamed(sessionId: string, name: string): void {
    const e = this.#by.get(sessionId);
    if (!e || e.info.name === name) return;
    e.info = { ...e.info, name };
    for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_RENAMED, [sessionId, name]);
  }

  /** The chat's name changed on some device: its watch tabs here follow. WHY: the device running it tells only its own windows, so a watch tab kept the name it opened with. */
  renameWatchesOf(chatId: string, name: string): void {
    for (const e of this.#by.values()) if (this.#d.chatOfVersion?.(e.version) === chatId) this.noteRenamed(e.sessionId, name);
  }

  /** Which visiting browsers have a watched tab open (their audience ids, never reused), for what a visit may do about it (ipc/mesh.ts). Gone with the tab. */
  readonly #visits = new WeakMap<Entry, Set<number>>();
  visitOpened(sessionId: string, audienceId: number): void {
    const e = this.#by.get(sessionId);
    if (!e) return;
    this.#visits.set(e, (this.#visits.get(e) ?? new Set<number>()).add(audienceId));
    this.tellViews(IPC.MESH_NOTICES_CHANGED); // the bar asks again now that its tab counts as open
  }
  visitClosed(sessionId: string, audienceId: number): void { const e = this.#by.get(sessionId); if (e) this.#visits.get(e)?.delete(audienceId); }
  visitHasOpen(chatId: string, audienceId: number): boolean { return [...this.#by.values()].some((e) => e.info.chatId === chatId && this.#visits.get(e)?.has(audienceId)); }
  /** A poke with no payload to the screens that are not windows of this computer. */
  tellViews(channel: string): void { if (this.#d.phoneView !== undefined) this.#d.toWindow(this.#d.phoneView, channel, [null]); }

  /** A window stopped showing the chat (closed it, or the window went). The proxy closes when nobody shows it. */
  leave(sessionId: string, windowId?: number): void {
    const e = this.#by.get(sessionId);
    if (!e) return;
    if (windowId !== undefined) e.windows.delete(windowId);
    if (windowId === undefined || e.windows.size === 0) this.close(sessionId);
  }
  close(sessionId: string, focusSessionId?: string): void {
    const e = this.#by.get(sessionId);
    if (!e) return;
    this.#by.delete(sessionId);
    this.#d.viewClosed?.(sessionId);
    // WHY: while a session of this id runs here the tab is that session's: ending the view must never take it off the screen
    if (focusSessionId === undefined && this.#d.isLocalSession(sessionId)) focusSessionId = sessionId;
    e.ended?.abort();
    e.off();
    e.proxy.close();
    // WHY no end-of-tab event when the replacement has the SAME id (a native chat keeps one id on every device): the window has one tab under that id, now the local session's, and ending "the watch tab" removed it. It only stops being a watched one.
    // (`inDoubt`: a send the other device never confirmed is still said to be in doubt)
    if (focusSessionId === sessionId) { for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_WATCH_STATE, [{ ...this.event(e), state: 'closed', ...(e.unconfirmed.size > 0 ? { inDoubt: [...e.unconfirmed.values()].map((u) => u.sendId) } : {}) }]); return; }
    // Replaced by the local session of the same chat (the same tab in place), or simply gone.
    const chatId = this.#d.chatOfVersion?.(e.version) ?? undefined;
    for (const w of e.windows) {
      if (focusSessionId) this.#d.toWindow(w, IPC.SESSION_REPLACED, chatId ? [sessionId, focusSessionId, chatId] : [sessionId, focusSessionId]);
      else this.#d.toWindow(w, IPC.SESSION_DESTROYED, [sessionId, 0]);
    }
    // WHY said here too: a window's record of who runs a chat (watch-state.ts) outlives the tab. A built-in chat started here later has this same id and was still named after the other device. After the destroy, so no tab is refilled.
    if (!focusSessionId) for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_WATCH_STATE, [{ ...this.event(e), state: 'closed' }]);
  }
  /** The window's own tab of a chat that moved away has ended; the chat now shows in `focusSessionId`. Phones hear it from publish (ipc-handlers.ts). */
  endedInto(windowId: number, endedSessionId: string, focusSessionId: string, chatId?: string): void {
    if (windowId !== PHONE_VIEW) this.#d.toWindow(windowId, IPC.SESSION_REPLACED, chatId ? [endedSessionId, focusSessionId, chatId] : [endedSessionId, focusSessionId]);
  }
  /**
   * This device now runs the chat itself: each watch tab of it is replaced by the local session `focusSessionId` (one chat, one tab). The window is told the old tab was replaced by that session, so it keeps the same chat selected and
   * carries what was typed in the old tab (renderer/state/swap-tab.ts). A tab with a send still unconfirmed is NOT closed: that message could not be carried, and two tabs is a loud, harmless state while a lost message is not.
   */
  closeWatchesOf(chatId: string, focusSessionId?: string): void {
    for (const e of [...this.#by.values()]) {
      if (this.#d.chatOfVersion?.(e.version) !== chatId) continue;
      // (not so for a view with the running session's own id: that is one tab, and a view left on it names the other device and takes what is typed there)
      if (e.unconfirmed.size > 0 && e.sessionId !== focusSessionId) { this.#d.info?.('left a watch tab of a chat that now runs here open: a message in it is still waiting to be confirmed'); continue; }
      this.#d.info?.('replacing the watch tab of a chat that now runs here');
      this.close(e.sessionId, focusSessionId);
    }
  }
  /**
   * A person asked for a chat this tab already shows, from `windowId` (undefined = a phone). The asking window switches to it itself; a window that does not
   * have the tab cannot, so the one that does is brought forward.
   */
  front(sessionId: string, windowId: number | undefined): void {
    const e = this.#by.get(sessionId);
    if (!e || windowId === undefined || e.windows.has(windowId)) return;
    const other = [...e.windows].find((w) => w !== PHONE_VIEW);
    if (other !== undefined) this.#d.focusTab?.(other, sessionId);
  }
  /** Watched chats a window should list as its own (session:list). */
  infosFor(windowId: number | undefined): SessionInfo[] {
    return [...this.#by.values()].filter((e) => windowId !== undefined && e.windows.has(windowId)).map((e) => e.info);
  }
  /** The version a watched chat shows (the Mesh knows chats by version), or null when this id is not a watched chat. */
  versionOf(sessionId: string): string | null { return this.#by.get(sessionId)?.version ?? null; }
  /** Which open of the chat on the running device this tab shows (the snapshot names it), or null when not known. */
  instanceOf(sessionId: string): string | null { return this.#by.get(sessionId)?.latest?.hostInstance ?? null; }
  /** How far this tab's view has seen its chat (proxy.ts `said`). */
  saidOf(sessionId: string): number | undefined { return this.#by.get(sessionId)?.proxy.said; }
  closeAll(): void { for (const id of [...this.#by.keys()]) this.close(id); }

  // ---------------------------------------------------------------- inside
  private event(e: Entry): WatchStateEvent { return { sessionId: e.sessionId, hostDevice: e.hostDevice, version: e.version, ...(e.info.chatId ? { chatId: e.info.chatId } : {}), state: e.repointFailed ? 'not-hosted' : e.proxy.state, ...(e.proxy.didNotStart && !e.repointFailed ? { didNotStart: e.proxy.didNotStart } : {}), ...(phoneCannotRun(process.platform, meshKindOf(e.info.provider)) ? { stays: true as const } : {}), ...(e.status && !e.repointFailed && e.proxy.state === 'live' ? { status: e.status } : {}) }; }  // (numbers read while the host was reachable are not shown once it is not: they would be stale)
  private onStatus(e: Entry, s: unknown): void {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return;
    // WHY: the device running the chat bumps `metaRev` when its pin / complete / tags / note change; the window's Session details reads them again (it listens for this same event a local change sends).
    const was = e.status?.metaRev; const now = (s as Record<string, unknown>).metaRev;
    // WHY a push that carries ONLY the change counter is merged into what is already shown: the device running the chat sends it when a pin / tag changes before it has any numbers of its own, and replacing the
    // status wholesale would blank the context %, branch and usage until the next full push. A full push still replaces everything (a number that went away must go away).
    const incoming = s as Record<string, unknown>;
    e.status = Object.keys(incoming).every((k) => k === 'metaRev') ? { ...(e.status ?? {}), ...incoming } : incoming;
    if (typeof now === 'number' && was !== undefined && was !== now) for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_META_CHANGED, [e.sessionId, {}]);
    this.sendState(e);
  }
  private sendState(e: Entry, only?: number): void {
    const ev = this.event(e);
    for (const w of only !== undefined ? [only] : e.windows) this.#d.toWindow(w, IPC.SESSION_WATCH_STATE, [ev]);
  }
  /** Keep the list of asks still waiting in step with what the window is shown (an ask is closed by its Resolved / Expired event). */
  private trackAsk(e: Entry, p: Push): void {
    if (p.type !== 'hook:event') return;
    const ev = p.payload as { type?: string } | null; const id = idOfAsk(p.payload);
    if (!id) return;
    if (ev?.type === 'PermissionRequest') e.asks.add(id);
    else if (ev?.type === 'PermissionResolved' || ev?.type === 'PermissionExpired') e.asks.delete(id);
  }
  private trackFill(e: Entry, r: Extract<OpenReply, { ok: true }>): void { e.asks.clear(); for (const p of r.before) { this.trackAsk(e, p); this.trackWaiting(e, p); } for (const p of r.after) { this.trackAsk(e, p); this.trackWaiting(e, p); } }
  /** Only messages nothing has been done with: one being delivered, edited or unconfirmed stays where it is. */
  private trackWaiting(e: Entry, p: Push): void {
    const live = p.type === 'session:live' ? p.payload as { kind?: string; queue?: QueuedItem[] } | null : null;
    if (live?.kind !== 'queue' || !Array.isArray(live.queue)) return;
    e.waiting = live.queue.filter((q) => typeof q?.queueId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(q.queueId) && typeof q.content === 'string' && (q.status ?? 'waiting') === 'waiting' && !q.editing)
      .map((q) => ({ id: q.queueId, content: q.content, text: q.content, attachments: (q.attachments ?? []).filter((a) => typeof a === 'string'), timestamp: q.timestamp ?? 0 }));
  }
  waitingOf(chatId: string): MeshUnsentRow[] { return [...this.#by.values()].filter((e) => this.#d.chatOfVersion?.(e.version) === chatId).flatMap((e) => e.waiting); }

  private noteView(e: Entry, instance: string | undefined): void {
    const chat = this.#d.chatOfVersion?.(e.version);
    if (chat) this.#d.viewOpened?.(e.sessionId, chat, (e.info.provider ?? 'claude') as 'claude' | 'native' | 'antigravity', instance);
  }
  private onRefill(e: Entry, reply: Extract<OpenReply, { ok: true }>): void {
    // WHY no "first fill" swallow any more (Mesh test rig): the entry used to skip the FIRST refill it heard, on the idea that it was the fill show() had already taken. show() takes its fill BEFORE this listener
    // exists, so that first refill was really the host coming back; skipping it left the window without the lines it missed while the host was away. Every fill this listener hears is a refill.
    // The device running the chat started it again (restart, dead program, a setting): same tab, filled again.
    if (reply.hostSessionId && reply.hostSessionId !== e.hostSessionId) { this.#d.log?.('watch: the chat came back under another session id'); e.hostSessionId = reply.hostSessionId; }
    reply = asTab(reply, e.hostSessionId, e.sessionId);
    e.latest = reply; e.since = [];
    this.trackFill(e, reply);
    this.noteView(e, reply.hostInstance);
    // a refill (the host came back, or a gap was found): every window shows it again from the new fill, the way a window whose fill expired does
    for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_REFILL, [e.sessionId]);
  }
  private onPush(e: Entry, raw: Push): void {
    const push = asTab(raw, e.hostSessionId, e.sessionId);
    // The chat's program ended over there: this tab does what the running computer's does (the ended bar and Resume; gone once it is closed there)
    if (push.type === IPC.SESSION_DESTROYED) {
      const { exitCode } = push.payload as { exitCode: number };
      if (!exitCode) { this.close(e.sessionId); return; }
      for (const w of e.windows) this.#d.toWindow(w, IPC.SESSION_DESTROYED, [e.sessionId, exitCode, undefined, e.info.chatId]);
      return;
    }
    this.trackAsk(e, push);
    this.trackWaiting(e, push);
    e.since.push(push);
    if (e.since.length > MAX_SINCE) {
      // too much to keep: ask the host for a fresh fill instead of keeping an unbounded copy (never a guess)
      e.since = []; e.latest = null;
      e.proxy.ask();
    }
    for (const w of e.windows) {
      const deliver = (): void => this.#d.toWindow(w, push.type, [push.payload]);
      if (!this.#d.fills.hold(`w${w}`, e.sessionId, deliver)) deliver();
    }
  }
}

// ---------------------------------------------------------------- the binding (like mesh/watch/app-bridge.ts: the app binds, the session channels and the mesh ask)
let bound: RemoteChats | null = null;
export function bindRemoteChats(next: RemoteChats | null): void { bound = next; }
export function remoteChats(): RemoteChats | null { return bound; }
