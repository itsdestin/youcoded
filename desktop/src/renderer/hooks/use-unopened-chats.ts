// A chat that was open at quit and could not start at this launch keeps its tab: the failed resume's sentence, Try
// again and Close. Try again is the ordinary resume, so a built-in chat is asked for a model.
import { useEffect, useRef } from 'react';
import type { ReopenEntry } from '../../shared/types';
import { arriving, type EndedInfo, } from '../state/session-registry';
import type { SessionRegistry } from './useSessionRegistry';
import { useChatDispatch } from '../state/chat-context';
import { sayableReason } from '../utils/sayable-reason';
import { withReason } from '../utils/ipc-error';
import { tabRunsChat } from '../../shared/chat-identity';

const PREFIX = 'unopened:';
const conversationOf = (id: string): string | null => (id.startsWith(PREFIX) ? id.slice(PREFIX.length) : null);

/** A tab with no chat behind it: nothing to read or ask the computer about. */
export const isUnopenedTab = (id: string): boolean => conversationOf(id) !== null;

/** The person closed such a tab: its chat no longer waits to reopen. */
export function forgetUnopened(info: EndedInfo | undefined): void {
  if (!info?.failed || !info.resume) return;
  // benign: the next launch tries it again.
  void window.claude.session.forgetReopen?.([info.resume.claudeSessionId])?.catch(() => {});
}

export function useUnopenedChats({ ready, sessions, registry, select, remove }: {
  ready: boolean;
  sessions: ReadonlyArray<{ id: string; resumeSessionId?: string; chatId?: string }>;
  registry: SessionRegistry;
  /** Puts it on screen only when nothing is. */ select: (id: string) => void;
  remove: (id: string) => void;
}): void {
  const dispatch = useChatDispatch();
  const asked = useRef(false);
  useEffect(() => {
    if (!ready || asked.current) return;
    asked.current = true;
    void Promise.resolve(window.claude.session.reopenList?.()).then((rows: ReopenEntry[] | undefined) => {
      for (const row of Array.isArray(rows) ? rows : []) {
        const id = PREFIX + row.id;
        const open = registry.get().sessions;
        if (open.some((s) => s.id === id || s.id === row.id || tabRunsChat(s, row.id))) continue;
        const info = { id, name: row.name || 'Untitled', cwd: row.cwd, provider: row.provider, skipPermissions: row.skipPermissions, permissionMode: 'normal', status: 'idle', createdAt: Date.now() } as never;
        dispatch({ type: 'SESSION_INIT', sessionId: id });
        registry.dispatch({ type: 'add', arriving: [arriving(info, { started: true })] });
        dispatch({ type: 'SESSION_PROCESS_EXITED', sessionId: id, exitCode: 1 });
        const why = sayableReason(row.error ? new Error(row.error) : undefined);
        registry.dispatch({ type: 'ended', id, info: { talked: true, readable: false, failed: withReason('resume this conversation', why),
          resume: { claudeSessionId: row.id, projectSlug: row.projectSlug, projectPath: row.cwd } } });
        // Back in its place among the others.
        const from = registry.get().sessions.findIndex((s) => s.id === id);
        if (row.place < from) registry.dispatch({ type: 'reorder', from, to: row.place });
        select(id);
      }
    }).catch(() => { /* benign: they stay listed and are tried again at the next launch */ });
  }, [ready, registry, dispatch, select]);
  // The chat started after all (Try again, the model picker, the Resume list): its placeholder goes.
  useEffect(() => {
    for (const s of sessions) {
      const chat = conversationOf(s.id);
      if (chat && sessions.some((o) => o !== s && (o.id === chat || tabRunsChat(o, chat)))) remove(s.id);
    }
  }, [sessions, remove]);
}
