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

/** All at once, so the chats are listed together. Each is tried once: one that cannot start would otherwise appear and
 *  vanish at every launch, and it is still in the Resume list. Cut off mid-start (a quit), it is tried again. */
export async function reopenOpenChats(
  store: Pick<WelcomeBackStore, 'atLaunch' | 'forget'>,
  start: (opts: ReopenStart) => Promise<unknown>,
): Promise<void> {
  const entries = await store.atLaunch();
  await Promise.all(entries.map(async (e) => {
    // Claude Code with no folder would open in the home folder; the other two find the saved folder themselves.
    if (!e.cwd && e.provider === 'claude') log('WARN', 'Reopen', 'a chat has no saved folder, so it was not reopened', { conversationId: e.conversationId });
    else {
      try {
        await start({ name: '', cwd: e.cwd ?? '', provider: e.provider, resumeSessionId: e.conversationId, skipPermissions: e.skipPermissions === true });
      } catch (cause) {
        log('WARN', 'Reopen', 'a chat was not reopened', { conversationId: e.conversationId, error: String(cause) });
      }
    }
    store.forget([e.conversationId]);
  }));
}
