// publish.ts — the one way a session-scoped push leaves the core: windows, phones and the session record
// in one call (ast-grep `no-paired-session-send-and-broadcast`). Events are numbered so a phone can ask for
// what it missed; a screen being filled has its pushes held (audience-fill.ts). Deliveries are injected.
import type { SessionRecords } from './session-record';
import type { AudienceFills } from './audience-fill';

/** Which screens, if any, wait for a held push: returns true when it took the delivery (it is queued). */
type HoldFn = (audienceId: number, deliver: () => void) => boolean;

export interface PublishDeps {
  records: Pick<SessionRecords, 'note' | 'epochOf'>;
  /** Holds a push for a screen that is being filled with this session. Omitted in tests that do not model one. */
  fills?: Pick<AudienceFills, 'hold'>;
  /**
   * The windows' leg: deliver `(channel, ...args)` to whoever owns or watches the session — exactly what
   * ipc-handlers' sendForSession does (owner + buddy subscribers, else the primary window). `hold` lets a window
   * that is being filled keep the delivery until its answer is out.
   */
  toWindows(sessionId: string, channel: string, args: unknown[], hold?: HoldFn): void;
  /**
   * The phones' leg: one `{type, payload}` message, with the event's `{epoch, seq}` when the record numbered it.
   * `socketIds` is the registry's answer to "which phones watch this session"; undefined means every connected phone.
   */
  toSockets(message: { type: string; payload: unknown; epoch?: string; seq?: number }, socketIds: number[] | undefined, hold?: HoldFn): void;
  /** The Mesh's leg (watching a chat from another device): told of every numbered event of a session, after the phones' leg. Failures never block anything. */
  toMesh?(sessionId: string, seq: number | null, push: { type: string; payload: unknown }): void;
  /** The registry's socket audience for a session; omitted in tests that do not model one. */
  socketsFor?(sessionId: string): number[] | undefined;
}

interface PublishOptions {
  /** What windows receive after the channel name, when it differs from the phones' payload (only
   *  session:meta-changed does). */
  windowArgs?: unknown[];
  /** Conversation-level push: every phone gets it and the record does not note it. `session:meta-changed` is
   *  keyed by the Claude id, which no phone watches. */
  everyPhone?: boolean;
  /** Runs between the windows' leg and the phones' leg; failures never block another audience. */
  afterWindows?: () => void;
  /** Replaces the windows' leg (the hook relay goes to the owner, never a buddy subscriber). */
  windows?: (sessionId: string, channel: string, args: unknown[], hold?: HoldFn) => void;
}

export type Publish = (sessionId: string, type: string, payload: unknown, options?: PublishOptions) => void;

export function createPublish(deps: PublishDeps): Publish {
  return function publish(sessionId, type, payload, options) {
    // Numbered first so the phone's copy carries it. A record bug must never cost a screen its event.
    let stamp: { epoch: string; seq: number } | null = null;
    if (!options?.everyPhone) try {
      const seq = deps.records.note(sessionId, type, payload);
      const epoch = seq === null ? null : deps.records.epochOf(sessionId);
      if (seq !== null && epoch) stamp = { epoch, seq };
    } catch (err) { console.warn('[publish] session record could not note an event:', type, String(err)); }
    const fills = deps.fills;
    const holdWindow: HoldFn | undefined = fills ? (id, deliver) => fills.hold(`w${id}`, sessionId, deliver) : undefined;
    const holdSocket: HoldFn | undefined = fills ? (id, deliver) => fills.hold(`s${id}`, sessionId, deliver) : undefined;
    // One disposed renderer must not stop phone delivery or the native tool loop.
    try { (options?.windows ?? deps.toWindows)(sessionId, type, options?.windowArgs ?? [payload], holdWindow); } catch { /* page loss is isolated */ }
    try { options?.afterWindows?.(); } catch { /* independent bookkeeping */ }
    try { deps.toSockets({ type, payload, ...(stamp ?? {}) }, options?.everyPhone ? undefined : deps.socketsFor?.(sessionId), options?.everyPhone ? undefined : holdSocket); } catch { /* disconnected phone */ }
    // The Mesh watchers' leg (a conversation-level push is not a session event, so it is not offered): isolated like the others.
    if (!options?.everyPhone && stamp) try { deps.toMesh?.(sessionId, stamp.seq, { type, payload }); } catch { /* benign: a watching device is never allowed to cost a screen its event */ }
  };
}
