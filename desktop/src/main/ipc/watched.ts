// watched.ts — one helper for "this chat runs on ANOTHER device" (Destin, watching deck W-13: full parity).
// A control pressed in a window on a chat that only WATCHES goes to the device running it as a named call, and the running device's own answer comes back as the answer. A window never does it to a local session
// of the same id (there is none), and a refusal or silence becomes the channel's own failure shape, so the screen says so instead of doing nothing.
import { remoteChats } from '../mesh-remote-chats';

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

/** undefined = the chat is not a watched one (do what the channel always did). Otherwise the running device's answer, or `failed(reason)` when it refused or did not answer. */
export function watchedCall(sessionId: unknown, channel: string, payload: Record<string, unknown>, failed: (reason: string) => unknown): Promise<unknown> | undefined {
  const watching = remoteChats();
  if (typeof sessionId !== 'string' || !watching?.owns(sessionId)) return undefined;
  return watching.hostCall(sessionId, channel, payload).then((r) => (r.ok ? r.result : failed(r.reason)));
}
