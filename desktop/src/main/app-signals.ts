// app-signals.ts — what ipc-handlers.ts needs from main.ts without importing it.
//
// main.ts starts Electron at module scope, so the headless backend (headless/headless-boot.ts, inside
// the Android app) must never load it. Attention forgetting is a hook main.ts fills in.
import { PERMISSION_OVERRIDES_DEFAULT, type PermissionOverrides } from '../shared/types';

// In-memory cache of the user's permission overrides, loaded from the defaults file and updated by
// prefs-service (through the sink ipc-handlers installs) whenever defaults:set is called.
let permissionOverrides: PermissionOverrides = { ...PERMISSION_OVERRIDES_DEFAULT };

/** Called on startup and after each defaults:set. */
export function setPermissionOverrides(overrides: Partial<PermissionOverrides>): void {
  permissionOverrides = { ...PERMISSION_OVERRIDES_DEFAULT, ...overrides };
}

/** The cache the auto-approve check reads on every permission ask. */
export function getPermissionOverrides(): PermissionOverrides {
  return permissionOverrides;
}

let forgetAttention: (sessionId: string) => void = () => {};

/** main.ts installs its attention aggregator's forget; the headless backend leaves the no-op. */
export function setForgetSessionAttention(fn: (sessionId: string) => void): void {
  forgetAttention = fn;
}

/** Called by ipc-handlers.ts on session-exit (see main.ts forgetSessionAttention for the WHY). */
export function forgetSessionAttention(sessionId: string): void {
  forgetAttention(sessionId);
}

let untrackChat: (sessionId: string) => void = () => {};

/** ipc-handlers.ts installs its own Welcome back untrack, which also forgets that the chat was already recorded. */
export function setUntrackClosedChat(fn: (sessionId: string) => void): void {
  untrackChat = fn;
}

/** Called by main.ts when a window closes and its chats are not to be offered again. */
export function untrackClosedChat(sessionId: string): void {
  untrackChat(sessionId);
}
