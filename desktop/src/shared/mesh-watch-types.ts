// mesh-watch-types.ts — the one channel a window uses to put a file or picture into a chat that another device RUNS (Destin, watching deck W-13, 2026-12-07: full parity).
// The bytes go to the device running the chat; the answer is the path ON THAT DEVICE, which the message must name. Types only: nothing here runs.
export interface MeshUploadRequest {
  /** The watched chat (the id this window knows it by). */
  sessionId: string;
  /** The file's name as it should be kept on the other device. Defaults to the local file's own name. */
  name?: string;
  /** A file on THIS device (the picker, a drop, a saved clipboard picture): main reads it, the window never carries its bytes. */
  localPath?: string;
  /** Or the bytes themselves, base64 (a pasted picture that has no file). */
  data?: string;
}
/** `reason` is the host's or the link's own word (too-big, host-offline, no-answer, ...); `message` is a sentence a chip can show as it is. */
export type MeshUploadResult = { ok: true; path: string } | { ok: false; reason: string; message: string };

/** The answer to a read asked of the device running a watched chat (`window.claude.mesh.watchCall`). `reason` is the host's or the link's own word. */
export type MeshWatchCallResult = { ok: true; result: unknown } | { ok: false; reason: string };
/** The calls a window may make of a watched chat's device without a screen of their own: reads and the one mode step; each is a named call the running device lists for peers (mesh/watch/policy.ts). */
export const WATCH_CALLS = ['prompt:menu', 'models:available', 'mode:cycle', 'mode:set', 'session:terminal-key', 'mesh:close-chat', 'artifacts:list-session'] as const;

/** The look-only terminal of a watched chat. `screen` only when it moved since `since`. 'old' = that app cannot send it; 'none' = not a watched chat with a terminal. */
export type MeshWatchTerminalResult = { ok: true; rev: number; screen?: import('./watch-screen').WatchScreen } | { ok: false; reason: 'old' | 'offline' | 'none' };
