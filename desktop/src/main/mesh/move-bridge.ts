// The seam between the Mesh's "run it there" code and the app's own sessions (the move-chat twin of watch/app-bridge.ts, which another builder is editing, so this lives beside it, not in it).
// Only functions. The app binds them once (main/mesh-move-host.ts, from ipc-handlers.ts); the Mesh asks. With nothing bound every answer is the safe one: nothing is running, nothing can be started.
import type { FreshChat } from './move-chat';
import type { MeshModelOffer, MeshNewChatFailure, MeshNewChatOffer, MeshNewChatWish, MeshUnsentRow } from '../../shared/mesh-devices-types';
import { type MeshChatKind } from '../../shared/mesh-chat-kind';
/** Why this device cannot run a chat of that kind at all: no working sign-in, no program, or a notice nobody accepted here. */
export type SignInRefusal = 'signed-out' | 'claude-missing' | 'agy-missing' | 'agy-signed-out' | 'agy-notice';
export type StartRefusal = 'project-missing' | 'model-missing' | 'cannot-start' | SignInRefusal;
/** `provider`: the provider id the chat ran on (an assistant chat is started only on that same provider and model; null = not known, which an assistant chat refuses). */
interface MoveStart {
  chat: string; cwd: string | null; runtime: MeshChatKind; model: string | null; provider: string | null;
  /** Talk-only start (the chat's project is not on this device): no folder is needed, the chat runs in a scratch folder with no tools. Never set for an ordinary start. */
  talkOnly?: boolean;
  /** Text for the assistant's instructions for this start only (mesh/talk-only-words.ts). Never written into the chat. */
  note?: string;
}

/** A started new chat's mesh id, or why nothing was started (nothing is left running then). */
export type NewChatStart = { ok: true; chat: string } | { ok: false; reason: MeshNewChatFailure; detail?: string };

export interface MoveHostApp {
  /** Tell the window holding this chat that it needs a newer YouCoded. */
  needsUpdate?(chat: string): void;
  /** What this device can start a new chat with (told to a paired device). */
  newChatOffer?(): Promise<MeshNewChatOffer>;
  /** Where and how a chat running here runs, for one with no message yet (nothing stored says it). */
  freshFacts?(chat: string): Promise<FreshChat | null>;
  /** Is this one of the folders this device offers for a new chat? Read from the saved list alone: the folder itself is not touched. */
  offersProject?(project: string): boolean;
  /** Start a NEW chat with these choices and answer once it has its chat id. The caller has passed `canStart`. */
  startNewChat?(wish: MeshNewChatWish): Promise<NewChatStart>;
  /** Helpers' files arrived under this chat: an open tab of it fills in their cards. */
  helpersLanded?(chat: string, keys: string[]): void;
  /** Is a live session of this chat open on this device? */
  hasSession(chat: string): boolean;
  /** Is a reply being written in this chat's live session right now (the computer's own record of the session, not a window's guess)? */
  replyRunning(chat: string): boolean;
  /** Why it counts as running, for the log. */
  replyWhy?(chat: string): string;
  /** End this chat's live session cleanly (its background commands and helpers stop with it). Resolves the window that showed it (null: none or not known). Nothing is thrown when no session exists. */
  endSession(chat: string): Promise<{ windowId: number | null; /** the session that ended (the window's old tab) */ sessionId?: string }>;
  /** Could this device start the chat by itself? Reads only: null = yes. WHY here and not in the Mesh: only the app knows which providers are signed in and which models are installed. */
  canStart(a: MoveStart & { fresh?: FreshChat }): Promise<StartRefusal | null>;
  /** This device's own models, told to a device whose chat this one refused for lack of its model. */
  offer?(): Promise<MeshModelOffer>;
  /** This device's binding for exactly this assistant model on this provider, or null when it does not have it. */
  /** Would Claude Code here, in this folder, take this model name? */
  claudeModelHere?(model: string, cwd: string | null): Promise<boolean>;
  nativeBinding?(model: string, provider: string): Promise<{ providerId: string; modelId: string } | null>;
  /** Only the sign-in part of canStart: can the chat's program run on this device at all (assistant chats carry their own sign-in: null)? The one question every takeover asks. */
  signInRefusal?(runtime: MeshChatKind): Promise<SignInRefusal | null>;
  /** Start (resume) the chat as a background tab of the existing window: no new window, no focus taken. `sessionId` is the id the transcript was placed under. True when it started (or already runs). */
  startSession(a: MoveStart & { sessionId: string; fresh?: FreshChat }): Promise<boolean>;
  /** Did the session last started for this conversation come up (false: it exited at once)? Asked after a window's own "Continue here" start. */
  cameUp?(conversationId: string): Promise<boolean | 'closed'>;
  /** Messages kept here for a chat that runs elsewhere, under any of the conversation ids it has had on this device. */
  unsent?(runtime: MeshChatKind, conversationIds: string[]): Promise<MeshUnsentRow[]>;
  dropUnsent?(runtime: MeshChatKind, conversationIds: string[], id: string): Promise<void>;
  /** The messages a watched tab of this chat shows as waiting on the computer that runs it: the newest this window heard. */
  watchedWaiting?(chat: string): MeshUnsentRow[];
  /** Keep messages typed elsewhere as not sent in this computer's own list for the chat. */
  takeInWaiting?(runtime: MeshChatKind, conversationId: string, rows: MeshUnsentRow[]): Promise<void>;
  /** A session that has just started and may still exit at once: whether it came up. Null when nothing is being judged. */
  settling?(sessionId: string): Promise<boolean | 'closed'> | null;
  /** Is a reply being written in ANY live session on this device? WHY (mesh/awake.ts): the device is kept awake per reply. Optional so a fake without it simply never holds the device awake. */
  anyReplyRunning?(): boolean;
  /** Why the last start of this chat failed, in the program's or the system's own words. */
  startFailure?(chat: string): string | undefined;
  /** Is a message waiting to be sent in the chat (queued behind a card or a pop-up)? */
  messageWaiting(chat: string): boolean;
  /** Stop sending what is waiting, without changing it, and name it (MoveTargetPort). */
  pauseWaiting?(chat: string): Promise<string[]>;
  resumeWaiting?(chat: string, ids: string[]): Promise<void>;
  /** The permission mode the chat's live session is in right now (the badge's name, or an assistant chat's), or null when unknown. The holder writes it in the hand-over entry (mesh/carried-mode.ts). */
  modeOf?(chat: string): string | null;
  /** The provider id the chat's live session runs on (assistant chats; null otherwise or when no session runs). */
  providerOf(chat: string): string | null;
}
/** `endSession` threw because the program is still running; asking again forces it. */
export const WOULD_NOT_END = 'the session would not end';
let app: MoveHostApp | null = null;
export const bindMoveHost = (next: MoveHostApp | null): void => { app = next; };
export const moveHost = (): MoveHostApp | null => app;
