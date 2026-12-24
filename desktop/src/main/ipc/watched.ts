// watched.ts — the helpers for "this chat runs on ANOTHER device" (Destin, watching deck W-13: full parity).
// A control pressed in a window on a chat that only WATCHES goes to the device running it as a named call, and the running device's own answer comes back as the answer. A window never does it to a local session
// of the same id (there is none), and a refusal or silence becomes the channel's own failure shape, so the screen says so instead of doing nothing.
import type { SendHold } from '../../shared/mesh-devices-types';
import { remoteChats } from '../mesh-remote-chats';
import { meshHost } from '../mesh/watch/app-bridge';
import { activeMeshUi } from '../mesh/active';
import { CHAT_COULDNT_TAKE_MESSAGE } from '../../renderer/utils/notice-words';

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

/** May this session take a message (MeshService.sendHeld)? null = yes. */
export function meshMoveHold(sessionId: string): SendHold | null {
  const chat = meshHost()?.chatIdForSession(sessionId);
  return chat ? (activeMeshUi()?.sendHeld(chat) ?? null) : null;
}

/** Must a message waiting in line for this session stay there? Not while a chat is only moving: the move carries the line itself. */
export function holdsWaiting(sessionId: string): boolean {
  const hold = meshMoveHold(sessionId);
  if (!hold) return false;
  switch (hold.why) {
    case 'moving': return false;
    case 'closed': case 'update': return true;
  }
}

let askContinue: ((sessionId: string, chatId: string) => void) | null = null;
/** The app says how a window is asked "Continue this chat here?" (ipc-handlers.ts). */
export const onClosedChatInput = (ask: (sessionId: string, chatId: string) => void): void => { askContinue = ask; };
let sayUpdate: ((sessionId: string, chatId: string) => void) | null = null;
/** The app says how a window is told a chat needs a newer YouCoded (ipc-handlers.ts). */
export const onUpdateNeeded = (say: (sessionId: string, chatId: string) => void): void => { sayUpdate = say; };
export const tellUpdateNeeded = (sessionId: string, chatId: string): void => sayUpdate?.(sessionId, chatId);
/** Something was typed into a chat that is closed here: it is refused, and this is the way out. */
export function askToContinue(sessionId: unknown): void {
  const chat = typeof sessionId === 'string' ? meshHost()?.chatIdForSession(sessionId) : null;
  if (!chat) return;
  if (activeMeshUi()?.sendHeld(chat)?.why === 'update') sayUpdate?.(sessionId as string, chat);
  else askContinue?.(sessionId as string, chat);
}

/** The one sentence every refused entry says (text, where there is some, stays where the person typed it). WHY no device named for '': the chat is not on its way anywhere. */
export function movingWords(hold: SendHold): string {
  switch (hold.why) {
    case 'update': return 'Update YouCoded to keep using this chat.';
    case 'moving': return `Moving this chat to ${hold.to}. Try again in a moment.`;
    case 'closed': return CHAT_COULDNT_TAKE_MESSAGE;
  }
}
