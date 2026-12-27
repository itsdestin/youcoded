// Unread replies and red dots, the same on every device: what happens here (reply-attention.ts, the session record) is
// written to the chat (mesh/read-state.ts), and what another device wrote is applied here.
import { noteRead, noteReply, noteWaits, readState, type ReadStateMesh, type Waits } from './mesh/read-state';
import type { Unseen } from './reply-attention';
import type { SessionSummary } from '../shared/session-summary-types';
import { log } from './logger';

export type ReadMesh = ReadStateMesh & { onRecordChange(cb: (chat: string) => void): () => void };

export interface ReadStateDeps {
  mesh(): ReadMesh | null;
  /** The chat this session runs here, else null. */
  runningChat(sessionId: string): string | null;
  /** The chat this session shows, whether it runs here or is only watched. */
  shownChat(sessionId: string): Promise<string | null>;
  summary(sessionId: string): SessionSummary | null;
  attention: { watches(conversation: string): boolean; readElsewhere(conversation: string): void };
  now?: () => number;
}

/** A screen reports on every bit of input; the chat's settings need not be read that often. */
const SEEN_AGAIN_MS = 5_000;
const conversationOf = (chat: string): string => chat.slice(chat.indexOf(':') + 1);
const failed = (cause: unknown): void => log('WARN', 'ReadState', 'unread or red could not be shared', { error: String(cause) });

export function createReadState(d: ReadStateDeps) {
  const now = d.now ?? Date.now;
  const red = new Map<string, { chat: string; waits: Waits | null }>();
  const seenAt = new Map<string, number>();
  /** Replies being written: a change seen meanwhile does not yet hold them. */
  const writing = new Map<string, number>();
  let listening: ReadMesh | null = null;
  let stop: (() => void) | null = null;

  async function changed(mesh: ReadMesh, chat: string): Promise<void> {
    if (writing.has(chat)) return;
    const settings = await mesh.settingsOf(chat);
    const { unread } = readState(settings);
    const conversation = conversationOf(chat);
    if (!unread) { if (settings.unread !== undefined) d.attention.readElsewhere(conversation); }
    else if (d.attention.watches(conversation)) await noteRead(mesh, chat); // the running device cannot know it is being watched here
  }

  function connect(): ReadMesh | null {
    const mesh = d.mesh();
    if (mesh !== listening) {
      stop?.();
      listening = mesh;
      stop = mesh ? mesh.onRecordChange((chat) => { void changed(mesh, chat).catch(failed); }) : null;
    }
    return mesh;
  }

  function redNow(sessionId: string): Waits | null {
    const s = d.summary(sessionId);
    return !s ? null : s.awaitingCount > 0 ? 'needs-you' : s.attention === 'error' ? 'error' : null;
  }

  /** Also call once for a session that just started: it clears a red left from before the app stopped. */
  function summaryChanged(sessionId: string): void {
    const mesh = connect(); const chat = d.runningChat(sessionId);
    if (!mesh || !chat) return;
    const waits = redNow(sessionId);
    const had = red.get(sessionId);
    if (had && had.chat === chat && had.waits === waits) return;
    red.set(sessionId, { chat, waits });
    void noteWaits(mesh, chat, waits).catch(failed);
  }

  return {
    summaryChanged,
    marked(sessionId: string, u: Unseen): void {
      const mesh = connect(); const chat = d.runningChat(sessionId);
      if (!mesh || !chat) return;
      writing.set(chat, (writing.get(chat) ?? 0) + 1);
      void noteReply(mesh, chat, u).catch(failed).finally(() => {
        const left = (writing.get(chat) ?? 1) - 1;
        if (left <= 0) writing.delete(chat); else writing.set(chat, left);
      });
    },
    seen(sessionId: string): void {
      const mesh = connect();
      if (!mesh || now() - (seenAt.get(sessionId) ?? -Infinity) < SEEN_AGAIN_MS) return;
      seenAt.set(sessionId, now());
      void d.shownChat(sessionId).then((chat) => (chat ? noteRead(mesh, chat) : undefined)).catch(failed);
    },
    /** `movedAway`: another device runs the chat now and its red is that device's to say. */
    closed(sessionId: string, movedAway: boolean): void {
      seenAt.delete(sessionId);
      const had = red.get(sessionId); red.delete(sessionId);
      const mesh = connect();
      if (mesh && had?.waits && !movedAway) void noteWaits(mesh, had.chat, null).catch(failed);
    },
  };
}
