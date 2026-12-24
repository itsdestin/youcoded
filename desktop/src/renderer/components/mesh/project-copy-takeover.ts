// project-copy-takeover.ts — "Enable sync and download" is TWO independent things (DECISIONS §7, Destin's coordinator 2026-12-13, two-computer run 4):
//   1. the project copy, which always starts and always runs to its end (its strip shows in the chat's tab);
//   2. the chat moving to this device, which happens only AFTER the copy is done and only if the takeover gate passes.
// WHY this exists: copy and takeover used to be one action, so on a device with no Claude sign-in the refused takeover cancelled the copy 10 ms after "preparing". A refused takeover must never cancel or undo the sync.
import type { MeshContinueResult, MeshResumeTarget } from '../../../shared/mesh-devices-types';

export interface TakeoverDeps {
  chat: string;
  /** Resolves when the copy of this chat has ended: 'done' (every file is here) or 'ended' (stopped or failed: the chat stays where it is). */
  copyEnded(): Promise<'done' | 'ended'>;
  /** Is the tab the person asked from still there? Absent: there was none. */
  tabOpen?(): Promise<boolean>;
  continueHere(): Promise<MeshContinueResult>;
  /** The window's own resume of the chat under the engine's answer; true once the local chat started. */
  resume(t: MeshResumeTarget, sessionId: string): Promise<boolean>;
  /** Make sure the chat the engine started is a tab on screen. */
  show(): Promise<boolean>;
  /** How to wait when the device running the chat is mid-reply (or has a message waiting). Absent = such a refusal is final, as before. */
  wait?: {
    /** false once the person gave up (the strip's Dismiss) or the tab is gone: the wait ends and the chat stays where it is */
    stillWanted(): Promise<boolean>;
    /** lets the strip say it is waiting (true) and stop saying it (false) */
    set(on: boolean): void;
    sleep(ms: number): Promise<void>;
    pollMs?: number;
  };
}
export type TakeoverOutcome = { kind: 'moved' } | { kind: 'stayed' } | { kind: 'refused'; failure: Extract<MeshContinueResult, { ok: false }>['failure'] };

/** After the copy: move the chat here if the engine's gate allows it. Never touches the copy itself. */
export async function takeOverWhenCopied(d: TakeoverDeps): Promise<TakeoverOutcome> {
  if ((await d.copyEnded()) !== 'done') return { kind: 'stayed' };
  // the person closed the chat while its files were copied: the copy is kept, the chat stays closed
  if (d.tabOpen && !(await d.tabOpen())) return { kind: 'stayed' };
  let r: MeshContinueResult;
  try {
    // WHY it waits (DECISIONS §4, a waiting move is never a hard block): a reply still being written on the other device only means "not yet". Ask again until it is idle, then the move goes on by itself.
    // Only these two refusals wait; a missing sign-in or any other refusal ends it at once, so an unsigned device never moves. The engine let go of its hold on each refusal, so waiting stops nothing there.
    for (;;) {
      r = await d.continueHere();
      const waits = !r.ok && d.wait && (r.failure.reason === 'reply-running' || r.failure.reason === 'message-waiting');
      if (!waits) break;
      d.wait!.set(true);
      await d.wait!.sleep(d.wait!.pollMs ?? 3000);
      if (!(await d.wait!.stillWanted())) { d.wait!.set(false); return { kind: 'stayed' }; }
    }
  } catch { d.wait?.set(false); return { kind: 'refused', failure: { reason: 'error' } }; }
  d.wait?.set(false);
  if (!r.ok) return { kind: 'refused', failure: r.failure };
  // the engine already started it (a chat that already had its project), or the window resumes it in the project that is here now
  if (r.started) return (await d.show()) ? { kind: 'moved' } : { kind: 'refused', failure: { reason: 'error' } };
  if (!r.resume) return { kind: 'refused', failure: { reason: 'error' } };
  return (await d.resume(r.resume, r.sessionId)) ? { kind: 'moved' } : { kind: 'refused', failure: { reason: 'error' } };
}
