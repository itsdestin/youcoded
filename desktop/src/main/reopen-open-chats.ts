// Chats that were open when the app stopped open again at the next launch, with no screen asking first.
import type { ReopenEntry, SessionProvider } from '../shared/types';
import type { WelcomeBackStore } from './welcome-back-store';
import { log } from './logger';

interface ReopenStart {
  name: string;
  cwd: string;
  provider: Exclude<SessionProvider, 'shell'>;
  resumeSessionId: string;
  skipPermissions: boolean;
  /** Its place in the list of open chats: the tabs are put in that order however long each takes. */
  launchPlace: number;
}

export interface ReopenDeps {
  start: (opts: ReopenStart) => Promise<unknown>;
  /** The Resume list: a chat's saved name, and its folder for a list saved by a version that did not note folders. */
  past: () => Promise<Array<{ sessionId: string; name: string; projectPath: string; projectSlug?: string }>>;
  /** The chat runs on another device now: show it here as a view of it. */
  showElsewhere: (chatId: string) => Promise<unknown>;
  /** A tab that only showed a chat another computer runs: put the view back, under its old id. Starts nothing. */
  restoreView?: (chatId: string, tab: string, place: number, instance?: string) => Promise<{ ok?: boolean; reason?: string }>;
}

/** Answers after which a view is over: the chat was deleted or closed, or this computer runs it now (and shows it as its own). */
const VIEW_OVER = new Set(['no-such-chat', 'closed', 'runs-here', 'id-clash']);

let waiting: Promise<ReopenEntry[]> = Promise.resolve([]);
/** Kept from the start of the run, so a window that asks before the chats have started waits for the answer. */
export function noteReopening(run: Promise<ReopenEntry[]>): void { waiting = run; }
export const unopenedChats = (): Promise<ReopenEntry[]> => waiting;

/** All at once, so the chats are listed together. A chat leaves the list only once it is open: one that could not start
 *  keeps its tab and is tried again at the next launch, until the person closes it (DECISIONS: nothing else closes a chat). */
export async function reopenOpenChats(
  store: Pick<WelcomeBackStore, 'atLaunch' | 'forget'>,
  deps: ReopenDeps,
): Promise<ReopenEntry[]> {
  const entries = await store.atLaunch();
  if (!entries.length) return [];
  const failed: ReopenEntry[] = [];
  const rows = await deps.past().catch((cause) => { log('WARN', 'Reopen', 'the saved chats could not be listed', { error: String(cause) }); return []; });
  const saved = new Map(rows.map((r) => [r.sessionId, r]));
  await Promise.all(entries.map(async (e, place) => {
    if (e.view) {
      // WHY not waited for: another computer can be slow to answer, and the chats that could not start are told to the window only when this run ends
      void deps.restoreView?.(e.view.chat, e.view.tab, place, e.instance).then((r) => {
        if (r.ok || VIEW_OVER.has(r.reason ?? '')) store.forget([e.conversationId]);
        else log('WARN', 'Reopen', 'a chat running on another device could not be shown', { conversationId: e.conversationId, reason: r.reason });
      }).catch((cause) => log('WARN', 'Reopen', 'a chat running on another device could not be shown', { conversationId: e.conversationId, error: String(cause) }));
      return;
    }
    const row = saved.get(e.conversationId);
    const cwd = e.cwd ?? row?.projectPath;
    const name = row && row.name !== 'Untitled' ? row.name : '';
    const keepTab = (error: string): void => {
      failed.push({ id: e.conversationId, skipPermissions: e.skipPermissions === true, provider: e.provider, name, cwd: cwd ?? '', projectSlug: row?.projectSlug ?? '', place, error });
    };
    // Claude Code with no folder would open in the home folder; the other two find the saved folder themselves.
    if (!cwd && e.provider === 'claude') { log('WARN', 'Reopen', 'a chat has no saved folder, so it was not reopened', { conversationId: e.conversationId }); keepTab(''); return; }
    try {
      await deps.start({ name, cwd: cwd ?? '', provider: e.provider, resumeSessionId: e.conversationId, skipPermissions: e.skipPermissions === true, launchPlace: place });
      store.forget([e.conversationId]);
    } catch (cause) {
      const elsewhere = /mesh-chat-elsewhere:([a-z-]+:[A-Za-z0-9_.-]+)/.exec(String(cause))?.[1];
      if (elsewhere) {
        // No view can be drawn of a chat whose device is off: it stays on the list and the log says why no tab appeared.
        const shown = await deps.showElsewhere(elsewhere).then((r) => r as { ok?: boolean; reason?: string } | undefined, (error) => ({ ok: false, reason: String(error) }));
        if (shown?.ok === false && shown.reason !== 'id-clash') log('WARN', 'Reopen', 'a chat running on another device could not be shown', { conversationId: e.conversationId, reason: shown.reason });
      }
      else {
        log('WARN', 'Reopen', 'a chat was not reopened', { conversationId: e.conversationId, error: String(cause) });
        keepTab(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }));
  return failed.sort((a, b) => a.place - b.place);
}
