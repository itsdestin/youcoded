import PartySocket from "partysocket";
import { roomEndMessage, ROOM_PASS_FAILED_MESSAGE } from "./room-end";

// Injected by Vite's `define` config when VITE_PARTYKIT_HOST is set;
// falls back to the production URL at build time.
// WHY api.youcoded.ai: hosted PartyKit shut down 2026-10-23. The Connect 4 and
// Chess rooms now run inside the marketplace Worker, at
// wss://api.youcoded.ai/parties/<connectfour|chess>/<room>. partysocket's
// default URL prefix is already "parties", so no extra option is needed.
// Builds from before this change still point at the dead PartyKit host.
declare const __PARTYKIT_HOST__: string | undefined;
const PARTYKIT_HOST =
  (typeof __PARTYKIT_HOST__ !== 'undefined' ? __PARTYKIT_HOST__ : null)
  ?? "api.youcoded.ai";

// Structural subset of PartySocket (really: ReconnectingWebSocket) that this
// file actually calls. The real PartySocket satisfies it automatically; a
// workbench fake only has to implement these five members, not the whole
// partysocket surface.
interface PartySocketSubset {
  addEventListener(type: string, cb: (event: any) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
}

// Workbench-only injection point (Task 7c). usePartyGame.ts constructs
// `new PartyClient(options)` with no way to pass a socket class, so a module-
// level override is the only seam that doesn't touch that production hook.
// Only dev/workbench/install-mock.ts ever calls this — it is gated there on
// the same `?signedIn=1` switch the rest of the workbench mock uses, and this
// stays null (real `PartySocket`, real server) in every shipped build.
type RoomQuery = Record<string, string | undefined | null>;
type PartySocketCtor = new (options: { host: string; room?: string; party?: string; query?: RoomQuery | (() => Promise<RoomQuery>) }) => PartySocketSubset;

let socketFactoryOverride: PartySocketCtor | null = null;
export function __setPartySocketFactory(factory: PartySocketCtor | null): void {
  socketFactoryOverride = factory;
}

export type MessageHandler = (data: any) => void;

// Close info forwarded to onClose so callers can surface the reason a socket
// dropped (e.g., 4001 superseded, 4003 heartbeat timeout, 1006 abnormal).
export interface CloseInfo {
  code: number;
  reason: string;
}

export interface PartyClientOptions {
  host?: string;
  party?: string;
  room: string;
  username: string;
  onMessage: MessageHandler;
  onOpen?: () => void;
  onClose?: (info: CloseInfo) => void;
  onError?: (error: Event) => void;
  /** The room is over for a reason the player should be told: the server ended it on purpose (idle, 6-hour
   *  limit, taken over by another device, ...) or no pass could be had to join. Called once, with plain words;
   *  the connection has already stopped retrying. A win or a normal leave never reaches this. */
  onEnded?: (message: string) => void;
  /** Fires if the socket hasn't opened after `slowConnectMs`. Used so the UI
   * can swap the bare "Connecting…" spinner for a friendlier "taking longer
   * than usual" message + probe the server to classify the cause. */
  onSlowConnect?: () => void;
  /** Default 10_000 ms. Partysocket's own backoff is opaque to callers, so
   * we wrap it with a single "is this dragging on?" timer. */
  slowConnectMs?: number;
}

const DEFAULT_SLOW_MS = 10_000;

// Standard WebSocket readyState constants — hoisted so this file can be
// bundled into the Android WebView without depending on `WebSocket` globals
// at module evaluation time.
const WS_OPEN = 1;

export class PartyClient {
  private socket: PartySocketSubset;
  private slowTimer: ReturnType<typeof setTimeout> | null = null;
  // Set when this app closed the connection itself (leaving, cancelling), so that is never reported as an ending.
  private closedByUs = false;

  constructor(options: PartyClientOptions) {
    const SocketCtor: PartySocketCtor = socketFactoryOverride ?? PartySocket;
    // The name the room calls this player, learned with each pass (see below).
    let roomName: string | null = null;
    // WHY a count and a flag: one failed pass lookup is often a blink (the library retries it), so only
    // repeated failures in a row mean the player is signed out or offline. `ended` makes sure the player is
    // told once, and never after they left on their own.
    let passFailures = 0;
    let ended = false;
    // WHY (2026-12-11 fresh review): the three-strikes stop is for the FIRST join only. Once the game has been
    // open, a short Wi-Fi drop makes the lookups fail too, and giving up then would end a live match whose room
    // is still waiting; after an open the library keeps retrying, as it always did.
    let everOpened = false;
    const end = (message: string) => {
      if (ended) return;
      ended = true;
      this.socket.close();
      options.onEnded?.(message);
    };
    // WHY a pass per connection (2026-11-09 final review F-3): the server only opens a room to a signed-in
    // player holding a one-time pass for that game and room. The pass comes from the app's backend, which holds
    // the sign-in (window.claude.arcade.roomTicket); the socket library calls this again for every reconnection,
    // because a pass works once. A failed lookup (signed out, offline) is an error the library retries.
    const passQuery = async (): Promise<RoomQuery> => {
      let res: any;
      try {
        res = await (window as any).claude.arcade.roomTicket(options.party ?? '', options.room);
      } catch (e) {
        res = { ok: false, message: e instanceof Error ? e.message : undefined };
      }
      if (!res?.ok || !res.value?.ticket) {
        // WHY three: the library waits longer between each try, so this is a few seconds of "still
        // cannot get in", not a single hiccup. Stopping here is what ends the endless "Joining…".
        if (!this.closedByUs && !everOpened && ++passFailures >= 3) end(ROOM_PASS_FAILED_MESSAGE);
        throw new Error(res?.message || 'Could not get a pass for this room.');
      }
      passFailures = 0;
      roomName = typeof res.value.username === 'string' ? res.value.username : null;
      return { ticket: res.value.ticket };
    };
    this.socket = new SocketCtor({
      host: options.host ?? PARTYKIT_HOST,
      room: options.room,
      party: options.party,
      // The workbench's fake room has no server to ask, and reads the name directly.
      query: socketFactoryOverride ? { username: options.username } : passQuery,
    });

    this.socket.addEventListener("message", (event) => {
      try {
        const data = JSON.parse(event.data);
        // The room names players itself now. Where its name for THIS player differs from the one the game
        // screens hold (options.username), translate it back, so "is this message mine?" keeps working.
        if (roomName && data && data.username === roomName && roomName !== options.username) data.username = options.username;
        options.onMessage(data);
      } catch {
        // Ignore non-JSON messages
      }
    });

    // Start the slow-connect timer. If the socket opens first, clear it;
    // otherwise fire onSlowConnect so callers can surface a friendlier state
    // without waiting on partysocket's silent reconnect loop.
    if (options.onSlowConnect) {
      const ms = options.slowConnectMs ?? DEFAULT_SLOW_MS;
      this.slowTimer = setTimeout(() => {
        this.slowTimer = null;
        if (this.socket.readyState !== WS_OPEN) {
          options.onSlowConnect!();
        }
      }, ms);
    }

    this.socket.addEventListener("open", () => {
      everOpened = true;
      if (this.slowTimer) {
        clearTimeout(this.slowTimer);
        this.slowTimer = null;
      }
      options.onOpen?.();
    });
    this.socket.addEventListener("close", (event: CloseEvent) => {
      // WHY end() instead of a bare close: a server-ended room (any 4000-range code: 4010/4011 would otherwise reopen a NEW
      // empty room under the same code) must stop retrying AND tell the game screen why, in words.
      const why = this.closedByUs ? null : roomEndMessage(event.code);
      if (why) end(why);
      // Forward code/reason so the caller can show *why* the socket dropped
      options.onClose?.({ code: event.code, reason: event.reason });
    });
    if (options.onError) {
      this.socket.addEventListener("error", options.onError);
    }
  }

  send(data: any): void {
    this.socket.send(JSON.stringify(data));
  }

  close(): void {
    this.closedByUs = true;
    if (this.slowTimer) {
      clearTimeout(this.slowTimer);
      this.slowTimer = null;
    }
    this.socket.close();
  }

  get readyState(): number {
    return this.socket.readyState;
  }
}
