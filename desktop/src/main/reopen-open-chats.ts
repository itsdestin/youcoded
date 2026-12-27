// Chats that were open when the app stopped open again at the next launch, with no screen asking first.
import type { SessionProvider } from '../shared/types';
import type { WelcomeBackStore } from './welcome-back-store';
import { log } from './logger';

export interface ReopenStart {
  name: string;
  cwd: string;
  provider: Exclude<SessionProvider, 'shell'>;
  resumeSessionId: string;
  skipPermissions: boolean;
}

export interface ReopenDeps {
  start: (opts: ReopenStart) => Promise<unknown>;
  /** The Resume list: a chat's saved name, and its folder for a list saved by a version that did not note folders. */
  past: () => Promise<Array<{ sessionId: string; name: string; projectPath: string }>>;
  /** The chat runs on another device now: show it here as a view of it. */
  showElsewhere: (chatId: string) => Promise<unknown>;
}

/** All at once, so the chats are listed together. A chat leaves the list only once it is open: one that could not start
 *  is tried again at the next launch, until the person closes it (DECISIONS: nothing else closes a chat). */
export async function reopenOpenChats(
  store: Pick<WelcomeBackStore, 'atLaunch' | 'forget'>,
  deps: ReopenDeps,
): Promise<void> {
  const entries = await store.atLaunch();
  if (!entries.length) return;
  const rows = await deps.past().catch((cause) => { log('WARN', 'Reopen', 'the saved chats could not be listed', { error: String(cause) }); return []; });
  const saved = new Map(rows.map((r) => [r.sessionId, r]));
  await Promise.all(entries.map(async (e) => {
    const row = saved.get(e.conversationId);
    const cwd = e.cwd ?? row?.projectPath;
    // Claude Code with no folder would open in the home folder; the other two find the saved folder themselves.
    if (!cwd && e.provider === 'claude') { log('WARN', 'Reopen', 'a chat has no saved folder, so it was not reopened', { conversationId: e.conversationId }); return; }
    const name = row && row.name !== 'Untitled' ? row.name : '';
    try {
      await deps.start({ name, cwd: cwd ?? '', provider: e.provider, resumeSessionId: e.conversationId, skipPermissions: e.skipPermissions === true });
      store.forget([e.conversationId]);
    } catch (cause) {
      const elsewhere = /mesh-chat-elsewhere:([a-z-]+:[A-Za-z0-9_.-]+)/.exec(String(cause))?.[1];
      if (elsewhere) {
        // No view can be drawn of a chat whose device is off: it stays on the list and the log says why no tab appeared.
        const shown = await deps.showElsewhere(elsewhere).then((r) => r as { ok?: boolean; reason?: string } | undefined, (error) => ({ ok: false, reason: String(error) }));
        if (shown?.ok === false && shown.reason !== 'id-clash') log('WARN', 'Reopen', 'a chat running on another device could not be shown', { conversationId: e.conversationId, reason: shown.reason });
      }
      else log('WARN', 'Reopen', 'a chat was not reopened', { conversationId: e.conversationId, error: String(cause) });
    }
  }));
}
