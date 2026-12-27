// The OPENS of chats this computer runs. One rule (Destin: closing a chat closes it on every device, always; nothing but the person brings it back):
// this computer keeps each chat's LATEST open on disk; a close names one open and ends that one only; a person's opening is a new one; a message restarting a program that died by itself continues the same one.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

/** A chat's latest open, how many messages a person has sent in it, and the number of the last one each sender sent. */
export interface OpenRecord { open: string; said: number; by: Record<string, number>; /** When a person last asked for the chat to run: the press behind a move or "Continue here", else this open's own start. */ act?: number }
/** Conversation id -> its record. `ready` resolves once what was saved before has been read. */
export interface OpenStore { get(conversation: string): OpenRecord | undefined; set(conversation: string, record: OpenRecord): void; delete(conversation: string): void; ready?(): Promise<void> }

/** Read once, written whole after a change, never blocking the app. `failed` is told: an unwritten record costs a view its "this was closed" answer after a restart, never a chat. */
export function fileOpenStore(file: () => string, failed: (cause: unknown) => void): OpenStore {
  const KEPT = 2_000;
  const all = new Map<string, OpenRecord>();
  /** Forgotten before the file was read: not to be brought back by it. */
  const gone = new Set<string>();
  const read = (async (): Promise<void> => {
    try {
      // (what was recorded while this was being read is newer than the file)
      for (const [c, o] of Object.entries(JSON.parse(await fs.promises.readFile(file(), 'utf8')) as Record<string, OpenRecord>)) if (!all.has(c) && !gone.has(c)) all.set(c, o);
    } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') failed(cause); }
  })();
  /** One write at a time, each of everything known when it starts. */
  let saving = read;
  const save = (): void => {
    saving = saving.then(async () => {
      try { const to = file(); const tmp = `${to}.${process.pid}.tmp`; await fs.promises.writeFile(tmp, JSON.stringify(Object.fromEntries(all))); await fs.promises.rename(tmp, to); } catch (cause) { failed(cause); }
    });
  };
  return {
    get: (c) => all.get(c),
    // (most recently written last; the oldest are let go: a chat with no record counts as not closed, and nothing starts by itself on that)
    set(c, r) { gone.delete(c); all.delete(c); all.set(c, r); if (all.size > KEPT) all.delete(all.keys().next().value as string); save(); },
    delete(c) { gone.add(c); if (all.delete(c)) save(); },
    ready: () => read,
  };
}

/**
 * A conversation id as the chat knows itself: a chat that moved back runs under a second id there, and everything kept per chat is kept under its own. Applied where a session
 * is turned into a conversation (ipc-handlers.ts), so no reader has to translate.
 */
export function chatsOwnId(conversation: string, keyFor: ((kind: 'claude-code', id: string) => string) | undefined): string {
  const keyed: unknown = keyFor?.('claude-code', conversation);
  return typeof keyed === 'string' ? keyed.slice('claude-code:'.length) : conversation;
}
export function createSessionOpens(conversationOf: (sessionId: string) => string, store: OpenStore, now: () => number = Date.now) {
  /** Running sessions and the open each one is. */
  const live = new Map<string, string>();
  /** The name each running session is recorded under: a new Claude Code session has a temporary one until the program reports in. */
  const under = new Map<string, string>();
  /** Conversations a person's press is bringing to this computer, before the program has started (memory only: after a restart, the next open is the person's own). */
  const taking = new Map<string, { act: number; since: number }>();
  /** Per conversation, the latest close this computer has read: an open made from now on was asked for after it, whatever the clocks say. */
  const closeRead = new Map<string, number>();
  const START_WITHIN_MS = 5 * 60_000;
  /** Conversations being restarted by a message: what starts is the latest open, not a new one. */
  const restarting = new Set<string>();
  return {
    /** The open this session is. Called when it starts and again when its conversation is learned, so the record is under the chat's own id. */
    instanceOf(sessionId: string): string {
      const conversation = conversationOf(sessionId);
      let open = live.get(sessionId);
      if (!open) {
        open = (restarting.has(conversation) ? store.get(conversation)?.open : undefined) ?? randomUUID();
        live.set(sessionId, open);
      }
      const before = under.get(sessionId);
      const moved = before !== undefined && before !== conversation && store.get(before)?.open === open ? store.get(before)! : null;
      if (moved) store.delete(before!);
      under.set(sessionId, conversation);
      if (store.get(conversation)?.open !== open) {
        const t = taking.get(conversation); taking.delete(conversation);
        const pressed = t && now() - t.since < START_WITHIN_MS ? t.act : undefined;
        store.set(conversation, moved ? { ...moved, ...(pressed === undefined ? {} : { act: pressed }) } : { open, said: 0, by: {}, act: pressed ?? Math.max(now(), (closeRead.get(conversation) ?? 0) + 1) });
      }
      return open;
    },
    peek: (sessionId: string): string | undefined => live.get(sessionId),
    /** The session ended, however it did. The record stays: it is what a later close or message is judged against. */
    ended(sessionId: string): void { live.delete(sessionId); },
    /** The name this session's chat is recorded under. Still answered after it ended: the window is told it with the end of the tab. */
    nameOf: (sessionId: string): string | undefined => under.get(sessionId),
    latest: async (conversation: string): Promise<string | undefined> => { await store.ready?.(); return store.get(conversation)?.open; },
    /** A person sent this session a message (`by`: the paired device it came from, or this one). Counted in the same step as the send. */
    said(sessionId: string, by: string): void {
      const conversation = conversationOf(sessionId); const r = store.get(conversation);
      if (r && r.open === live.get(sessionId)) store.set(conversation, { ...r, said: r.said + 1, by: { ...r.by, [by.slice(0, 16)]: r.said + 1 } });
    },
    saidIn(sessionId: string): number { return store.get(conversationOf(sessionId))?.said ?? 0; },
    /** Did somebody other than `closer` send a message in this open after the `seen`-th? Then a close made without knowing of it does not end the chat. */
    usedSince: async (conversation: string, open: string, seen: number, closer: string): Promise<boolean> => {
      await store.ready?.();
      const r = store.get(conversation);
      return r?.open === open && Object.entries(r.by).some(([by, n]) => by !== closer && n > seen);
    },
    /** The next open of this chat here is the one a press made at `act` starts; null: that start did not happen. */
    takingOver(conversation: string, act: number | null): void { if (act === null) taking.delete(conversation); else taking.set(conversation, { act, since: now() }); },
    seenClose(conversation: string, at: number): void { if (at > (closeRead.get(conversation) ?? 0)) closeRead.set(conversation, at); },
    /**
     * The open here that a close outlived: pressed after the person last asked for the chat to run, on a tab of an earlier copy of it (it had moved and
     * that computer had not heard). Not one typed in since: the person closing could not have seen those messages.
     */
    outlived: async (conversation: string, closedAt: readonly number[]): Promise<string | undefined> => {
      await store.ready?.();
      const r = store.get(conversation);
      return r?.act !== undefined && r.said === 0 && closedAt.some((at) => at >= r.act!) ? r.open : undefined;
    },
    restarting(conversation: string, on: boolean): void { if (on) restarting.add(conversation); else restarting.delete(conversation); },
    /** The chat moved to another device: that one keeps its record now. */
    forget(conversation: string): void { store.delete(conversation); },
  };
}
