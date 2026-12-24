// The OPENS of chats this computer runs. One rule (Destin: closing a chat closes it on every device, always; nothing but the person brings it back):
// this computer keeps each chat's LATEST open on disk; a close names one open and ends that one only; a person's opening is a new one; a message restarting a program that died by itself continues the same one.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

/** Conversation id -> its latest open. */
export interface OpenStore { get(conversation: string): string | undefined; set(conversation: string, open: string): void; delete(conversation: string): void }

/** Read once, written whole on every change. `failed` is told: an unwritten record costs a view its "this was closed" answer after a restart, never a chat. */
export function fileOpenStore(file: () => string, failed: (cause: unknown) => void): OpenStore {
  let all: Map<string, string> | null = null;
  const load = (): Map<string, string> => {
    if (all) return all;
    try { all = new Map(Object.entries(JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, string>)); } catch (cause) { all = new Map(); if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') failed(cause); }
    return all;
  };
  const save = (): void => {
    try { const to = file(); fs.writeFileSync(`${to}.tmp`, JSON.stringify(Object.fromEntries(load()))); fs.renameSync(`${to}.tmp`, to); } catch (cause) { failed(cause); }
  };
  return {
    get: (c) => load().get(c),
    set(c, o) { if (load().get(c) === o) return; load().set(c, o); save(); },
    delete(c) { if (load().delete(c)) save(); },
  };
}

export function createSessionOpens(conversationOf: (sessionId: string) => string, store: OpenStore) {
  /** Running sessions and the open each one is. */
  const live = new Map<string, string>();
  /** Conversations being restarted by a message: what starts is the latest open, not a new one. */
  const restarting = new Set<string>();
  return {
    /** The open this session is. Called when it starts and again when its conversation is learned, so the record is under the chat's own id. */
    instanceOf(sessionId: string): string {
      const conversation = conversationOf(sessionId);
      let open = live.get(sessionId);
      if (!open) {
        open = (restarting.has(conversation) ? store.get(conversation) : undefined) ?? randomUUID();
        live.set(sessionId, open);
      }
      store.set(conversation, open);
      return open;
    },
    peek: (sessionId: string): string | undefined => live.get(sessionId),
    /** The session ended, however it did. The record stays: it is what a later close or message is judged against. */
    ended(sessionId: string): void { live.delete(sessionId); },
    latest: (conversation: string): string | undefined => store.get(conversation),
    restarting(conversation: string, on: boolean): void { if (on) restarting.add(conversation); else restarting.delete(conversation); },
    /** The chat moved to another device: that one keeps its record now. */
    forget(conversation: string): void { store.delete(conversation); },
  };
}
