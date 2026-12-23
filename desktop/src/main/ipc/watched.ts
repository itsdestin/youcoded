// watched.ts — the helpers for "this chat runs on ANOTHER device" (Destin, watching deck W-13: full parity).
// A control pressed in a window on a chat that only WATCHES goes to the device running it as a named call, and the running device's own answer comes back as the answer. A window never does it to a local session
// of the same id (there is none), and a refusal or silence becomes the channel's own failure shape, so the screen says so instead of doing nothing.
import { remoteChats } from '../mesh-remote-chats';
import { meshHost } from '../mesh/watch/app-bridge';
import { activeMeshUi } from '../mesh/active';

/** The words a failure carries, for the places that show one (the host's or the link's own word for why, never a guessed cause). */
export function watchFailureText(reason: string): string {
  switch (reason) {
    case 'model-not-available': return 'The device running this chat does not have that model.';
    case 'host-offline': case 'connecting': return 'The device running this chat is not reachable right now.';
    case 'no-answer': return 'The device running this chat did not confirm that. Check there before trying again.';
    case 'update-needed': return 'This app is older than the device running this chat. Update it to do that here.';
    default: return `The device running this chat did not take that (${reason}).`;
  }
}

type RemoteChats = NonNullable<ReturnType<typeof remoteChats>>;

/** undefined = the chat is not a watched one. Otherwise what `run` got from the device running it. */
export function ifWatched<T>(sessionId: unknown, run: (watching: RemoteChats, sessionId: string) => T): T | undefined {
  const watching = remoteChats();
  if (typeof sessionId !== 'string' || !watching?.owns(sessionId)) return undefined;
  return run(watching, sessionId);
}

/** A `watched` rule that sends the call under its own name: the running device's answer comes back, or `failed(reason)` when it refused or did not answer. */
export function forwarded<P extends { sessionId?: unknown }>(send: (payload: P) => Record<string, unknown>, failed: (reason: string, payload: P) => unknown, answered?: (result: unknown, payload: P) => void) {
  return (payload: P, channel: string) => ifWatched(payload?.sessionId, (watching, sessionId) => watching.hostCall(sessionId, channel, send(payload)).then((r) => {
    if (!r.ok) return failed(r.reason, payload);
    answered?.(r.result, payload);
    return r.result;
  }));
}

/** A `watched` rule for a native chat's controls; a refusal is also pushed to the window (mesh-remote-chats.ts nativeControl). */
export function controlled<P extends { sessionId?: unknown }>(what: Parameters<RemoteChats['nativeControl']>[1], send: (payload: P) => Record<string, unknown> = () => ({})) {
  return (payload: P) => ifWatched(payload?.sessionId, (watching, sessionId) => watching.nativeControl(sessionId, what, send(payload))
    .then((r) => (r.ok ? (r.result ?? true) : (what === 'kill-shell' ? { ok: false as const, reason: r.reason ?? 'not-reachable' } : false))));
}

/** While a chat of this device is being moved away: the name to say ("Moving this chat to Desktop"), else null. */
export function meshMoveHold(sessionId: string): string | null {
  const chat = meshHost()?.chatIdForSession(sessionId);
  return chat ? (activeMeshUi()?.sendHeld(chat) ?? null) : null;
}

/** The one sentence every refused entry says while a chat is being moved away (text, where there is some, stays where the person typed it). */
export const movingWords = (to: string): string => `Moving this chat to ${to}. Try again in a moment.`;
