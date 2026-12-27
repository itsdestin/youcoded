// How a family file writes one table entry (separate from channel-table.ts to avoid an import cycle). Add the
// rows to `ChannelTypes` in shared/backend-contract.ts first; the handler returns a plain value and BOTH
// doors run it.
import type { PhoneDoors } from '../office/office-phone-door';
import type { ChannelCtx, ChannelDef, ChannelTypes } from '../../shared/backend-contract';
import type { RemoteNativeRuntime } from '../create-runtime';
import type { CreateSessionDeps } from '../dev-tools';
import type { PageSocketEvent } from '../../shared/pages-types';
import type { PushResult } from '../pages/page-live-socket';
import { askToContinue, meshMoveHold } from './watched';
import { meshHost } from '../mesh/watch/app-bridge';
import { IPC } from '../../shared/backend-contract';

/** Filled by the DESKTOP door only, so only a `desktopOnly` entry may use it. */
export interface DesktopServices {
  /** This computer's windows only, NOT phones (`ctx.broadcast` would reach both). */
  sendToWindows(channel: string, payload: unknown): void;
  /** Phones only, not the computer's windows. */
  sendToPhones(message: { type: string; payload: unknown }): void;
  /** Folders of every open session (the document-comment folder gate). */
  sessionRoots(): string[];
  sessionManager: CreateSessionDeps['sessionManager'] & { getSession(id: string): { cwd: string } | undefined; ensureClaudeCode(): Promise<void> };
}
/** The calling window's web contents, desktop door only. */
interface DesktopSender { id: number; isDestroyed?(): boolean; send?(channel: string, ...args: any[]): void; once?(event: string, listener: () => void): unknown; on?(event: string, listener: (...args: any[]) => void): unknown }
/** What only the PHONE door holds. */
interface RemoteServices {
  /** The folders of every open session: a folder known only this way answers only that session's own records. */
  sessionRoots(): string[];
  /** This phone's project-watcher id (negative, never a window id), dropped when its socket closes. */
  watchSubscriberId(): number;
  /** This phone's watcher id if it has one yet, without making one (an unwatch before any watch is a no-op). */
  currentWatchId(): number | undefined;
  /** Only an open session has a folder, so a phone cannot name its own. */
  sessionCwd(sessionId: string): string | undefined;
  /** The roots this phone is already watching (capped per socket). */
  watchedRoots: Set<string>;
  /** A short-lived download link bound to this phone and this socket. */
  mintDownload(request: { absolutePath: unknown; projectRoot?: string; artifactId?: string }): Promise<unknown>;
  /** Document-comment watcher id, counted apart from the project watcher's. */
  docCommentsSubscriberId(): number;
  /** The id above if this phone has one yet, without making one (an unwatch before any watch is a no-op). */
  currentDocCommentsId(): number | undefined;
  /** Every OTHER phone. `queueWhileRestoring` holds it for one still catching up. */
  /** This connection's part in a terminal's size (lent-size.ts VisitorSizes). */
  terminal: { resize(sessionId: string, cols: number, rows: number): void; opened(sessionId: string): void; closed(sessionId: string): void };
  relayToOthers(message: { type: string; payload: unknown }, opts?: { queueWhileRestoring?: boolean }): void;
  /** Send to this computer's own windows only. */
  sendToWindows(channel: string, payload: unknown): void;
  /** A live page-socket event to THIS phone only, never queued. 'backed-up' = it stopped reading, so close that
   *  page socket, not the phone's connection. */
  pageSocketPush(event: PageSocketEvent): PushResult;
  /** This phone as an Office window of its own, and where its editors are served (office-phone-door.ts). */
  office?(): { sender: DesktopSender; doors: PhoneDoors; device: string; peer: string };
  /** This phone as a window of its own to the assistant's Browser; gone with its connection. */
  browserScreen?(): DesktopSender;
  /** True when this phone said it reads binary answer frames; otherwise answer in base64. */
  acceptsBinary?(): boolean;
  /** For the read-only admin channels. */
  host: RemoteHost;
  /** WHY (pages sharing task 20): the second-port wall listener of the host this phone is on. `port()` is null while that listener is
   *  not running (remote access off, or its port was taken), and then wall:open answers WALL_UNAVAILABLE. `peer()` is this
   *  phone's network address, which the wall binds a document to. */
  wall?: { port(): number | null; peer(): string };
}
/** The slice of the remote-access host the admin entries read. */
export interface RemoteHost {
  config: { toSafeObject(): Record<string, unknown>; port: number };
  getClientCount(): number;
  getStatus(): unknown;
  getDeviceList(): unknown[];
}
/** `audienceId`: the screen's window-registry id (negative for a phone). `afterReply` runs once the answer is
 *  sent: session:open holds that screen's pushes until then.
 *  `peer`: the call comes from a paired device through the Mesh (watch/host-port.ts), not from a phone: only entries marked `peerAllowed` run. */
export type MainChannelCtx = ChannelCtx<RemoteNativeRuntime> & { desktop?: DesktopServices; remote?: RemoteServices; sender?: DesktopSender; audienceId?: number; peer?: boolean; afterReply?: (fn: () => void) => void };
export type MainChannelDef<Payload = any, Result = any> = ChannelDef<MainChannelCtx, Payload, Result>;

/** A table entry whose name pins its payload and answer types to ChannelTypes. */
export type TypedChannelDef<N extends keyof ChannelTypes> = Omit<
  MainChannelDef<ChannelTypes[N]['request'], ChannelTypes[N]['response']>,
  'name' | 'handler'
> & {
  name: N;
  handler: (
    payload: ChannelTypes[N]['request'],
    ctx: MainChannelCtx,
  ) => ChannelTypes[N]['response'] | Promise<ChannelTypes[N]['response']>;
};

/** At compile time it checks the handler against the channel's declared types. At run time it returns the entry unchanged, unless the entry declares `watched` or `holdWhileMoving`. */
export function defineChannel<N extends keyof ChannelTypes>(def: TypedChannelDef<N>): MainChannelDef {
  const entry = def as MainChannelDef;
  const forward = typeof entry.watched === 'function' ? entry.watched : undefined;
  const hold = entry.holdWhileMoving;
  const said = entry.personSaid;
  if (!forward && !hold && !said) return entry;
  const run = entry.handler;
  // WHY the handler itself is wrapped: the computer's windows call it directly and phones and paired devices through serveRemoteChannel, so this is the one place all three pass.
  // WHY not async: keystrokes come through here, and a message's hold check must run in the same step as the send it guards.
  const handler: MainChannelDef['handler'] = (payload, ctx) => {
    const sent = forward?.(payload, entry.name);
    // a fire-and-forget entry never hands its forwarded promise to a door, which would make the phone door wait for the other device
    if (sent !== undefined) return entry.kind === 'on' ? undefined : sent;
    const held = hold && (hold.when?.(payload) ?? true) ? meshMoveHold(payload?.sessionId) : null;
    const closed = held?.why === 'closed';
    if (!held || (closed && hold!.alsoWhenClosed?.(payload))) {
      // (session-opens.ts: a message somebody typed keeps the chat from being ended by a close that did not know of it)
      if (said?.(payload)) meshHost()?.noteSaid?.((payload as { sessionId: string }).sessionId, ctx.peer ? ctx.deviceId ?? 'peer' : 'here');
      return run(payload, ctx);
    }
    // WHY only Enter in the terminal: each letter typed there is its own call
    if (closed && (entry.name !== IPC.SESSION_INPUT || /[\r\n]/.test((payload as { text: string }).text))) askToContinue(payload?.sessionId);
    return hold!.answer(held, payload);
  };
  return { ...entry, handler };
}
