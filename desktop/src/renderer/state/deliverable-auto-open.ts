// When a SendUserFile result asking for display:"render" arrives, opens the file panel to
// the call's first file, under seven guards injected as predicates. React-free.
//
// Replay has no flag (and `isThinking` toggles during it), so history is told apart by when
// the result was RECORDED: native events keep their original `timestamp`; Claude Code ones
// carry `data.recordedAt`, since the watcher's `timestamp` is parse time. Session switches
// replay too, so honored toolUseIds are remembered. Remaining gap: a relaunch within the
// fresh window opens the file once more.
import type { TranscriptEvent } from '../../shared/types';

export const FRESH_WINDOW_MS = 60_000;
const PENDING_CAP = 200;
const HONORED_CAP = 500;

export interface DeliverableAutoOpenDeps {
  /** The focused conversation (App.tsx `sessionId` state). */
  getFocusedSessionId: () => string | null;
  /** Electron + wide viewport only. */
  canAutoOpen: () => boolean;
  /** Runs `action` now, or behind the unsaved-edits dialog. */
  guard: (action: () => void) => void;
  /** Same path a tile click takes. */
  open: (sessionId: string, path: string) => void;
  now?: () => number;
}

export interface DeliverableAutoOpen {
  handle: (event: TranscriptEvent) => void;
  dispose: () => void;
}

export function createDeliverableAutoOpen(deps: DeliverableAutoOpenDeps): DeliverableAutoOpen {
  const now = deps.now ?? (() => Date.now());
  // render-requesting calls, keyed by toolUseId — the result carries no input.
  const pending = new Map<string, { sessionId: string; firstFile: string }>();
  // One auto-open per reply; a user message (every turn start) reopens the slot.
  const openedThisReply = new Set<string>();
  // toolUseIds already honored — insertion-ordered so the cap evicts oldest.
  const honored = new Set<string>();
  let disposed = false;

  const handle = (event: TranscriptEvent) => {
    if (disposed) return;
    if (!event?.type || !event.sessionId) return;

    if (event.type === 'user-message') { openedThisReply.delete(event.sessionId); return; }

    if (event.type === 'tool-use') {
      if (event.data?.toolName !== 'SendUserFile') return;
      const id = event.data.toolUseId;
      const input = event.data.toolInput ?? {};
      if (!id || input.display !== 'render') return;           // #1 explicit render only
      const files = Array.isArray(input.files) ? input.files.filter((f): f is string => typeof f === 'string' && f.length > 0) : [];
      if (!files.length) return;
      if (pending.size >= PENDING_CAP) pending.delete(pending.keys().next().value as string);
      pending.set(id, { sessionId: event.sessionId, firstFile: files[0] });
      return;
    }

    if (event.type !== 'tool-result') return;
    const id = event.data?.toolUseId;
    if (!id) return;
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    if (event.data?.isError) return;                            // nothing was sent
    const recordedAt = event.data?.recordedAt ?? event.timestamp ?? 0;
    if (now() - recordedAt > FRESH_WINDOW_MS) return;           // #4 history, not live
    if (honored.has(id)) return;                                // #7 already opened once (replay)
    if (!deps.canAutoOpen()) return;                            // #2
    if (deps.getFocusedSessionId() !== call.sessionId) return;  // #3
    if (openedThisReply.has(call.sessionId)) return;            // #5 one per reply
    openedThisReply.add(call.sessionId);
    if (honored.size >= HONORED_CAP) honored.delete(honored.values().next().value as string);
    honored.add(id);
    deps.guard(() => deps.open(call.sessionId, call.firstFile)); // #6 unsaved edits
  };

  return {
    handle,
    dispose: () => { disposed = true; pending.clear(); openedThisReply.clear(); honored.clear(); },
  };
}
