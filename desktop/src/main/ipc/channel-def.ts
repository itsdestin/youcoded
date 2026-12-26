// How a family file writes one table entry (separate from channel-table.ts to avoid an import cycle). Add the
// rows to `ChannelTypes` in shared/backend-contract.ts first; the handler returns a plain value and BOTH
// doors run it.
import type { PhoneDoors } from '../office/office-phone-door';
import type { ChannelCtx, ChannelDef, ChannelTypes } from '../../shared/backend-contract';
import type { RemoteNativeRuntime } from '../create-runtime';
import type { CreateSessionDeps } from '../dev-tools';
import type { PageSocketEvent } from '../../shared/pages-types';
import type { PushResult } from '../pages/page-live-socket';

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
 *  sent: session:open holds that screen's pushes until then. */
export type MainChannelCtx = ChannelCtx<RemoteNativeRuntime> & { desktop?: DesktopServices; remote?: RemoteServices; sender?: DesktopSender; audienceId?: number; afterReply?: (fn: () => void) => void };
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

/** Identity at runtime; at compile time it checks the handler against the channel's declared types. */
export function defineChannel<N extends keyof ChannelTypes>(def: TypedChannelDef<N>): MainChannelDef {
  return def as MainChannelDef;
}
