// page-assistant-session.ts — where a chat for a page meets session start-up and the transcript.
// ipc-handlers.ts calls
// these three at its own points; the logic lives here so that file does not grow.
import path from 'node:path';
import { getPagesService } from './pages-service';
import { buildPageAssistantNote } from './page-assistant-note';
import { log } from '../logger';
import { isRealSessionName } from '../../shared/session-title';
import type { CreateSessionOpts } from '../session-manager';
import type { SessionInfo } from '../../shared/types';
import type { TranscriptEvent } from '../../shared/transcript-event-types';

/** `reopened`: a page's saved chat opened by another door (Welcome back, the Resume list). */
export interface PageChatStart {
  id: string; note: string; reopened?: boolean;
  /** A reopened one: the id the page's record knows this chat by. */
  savedAs?: string;
  /** The page's name, worn by a new chat until it is titled, so unused page chats can be told apart. */
  standInName?: string;
}

/** Before the session is made. The note reaches each assistant its own way: Claude Code as a start-up flag (here),
 *  the built-in one as a prompt part (pageChatStarted), Antigravity as the new conversation's instructions
 *  (ipc-handlers, from `page.note`). WHY the note is built HERE and a caller's `appendSystemPrompt` is always dropped:
 *  instructions to the model come from the page on disk, never from a window's or a phone's request. A NEW page
 *  chat starts in the page's project folder (the folder holding Pages/<page>/, so it sits under a real project in
 *  Resume); a resumed one keeps its conversation's own folder. */
/** `otherNames`: the other ids this chat has had on this device (a moved chat is resumed under a newer file than the one a page saved). */
export async function preparePageChat(raw: CreateSessionOpts, otherNames?: string[]): Promise<{ opts: CreateSessionOpts; page: PageChatStart | null }> {
  const { appendSystemPrompt: _callerPrompt, pageId: asked, ...opts } = raw;
  if (opts.provider === 'shell') return { opts, page: null };
  const svc = getPagesService();
  const named = typeof asked === 'string' && asked ? asked : null;
  // WHY looked up: Welcome back and the Resume list reopen a conversation without saying it is a page's chat. The
  // page then thought its chat was closed, asked to open it again, and was thrown back to the main chat.
  let pageId = named;
  let savedAs = opts.resumeSessionId;
  for (const id of named || !opts.resumeSessionId ? [] : [opts.resumeSessionId, ...(Array.isArray(otherNames) ? otherNames : [])]) {
    pageId = (await svc?.assistantChats.pageOfConversation(id).catch(() => null)) ?? null; // benign: it reopens as an ordinary chat
    if (pageId) { savedAs = id; break; }
  }
  if (!pageId) return { opts, page: null };
  const dir = svc ? await svc.store.pageDir(pageId) : null;
  const summary = dir ? (await svc!.store.list()).find((p) => p.id === pageId) : undefined;
  if (!dir || !summary) {
    if (!named) return { opts, page: null };
    throw new Error('This page is no longer in your library.');
  }
  const cwd = opts.resumeSessionId ? opts.cwd : path.dirname(path.dirname(dir));
  const note = await buildPageAssistantNote(summary, dir, cwd);
  const standInName = !opts.resumeSessionId && !isRealSessionName(opts.name) ? summary.name : undefined;
  return {
    opts: { ...opts, cwd, ...(standInName ? { name: standInName } : {}), ...((opts.provider ?? 'claude') === 'claude' ? { appendSystemPrompt: note } : {}) },
    page: { id: summary.id, note, ...(standInName ? { standInName } : {}), ...(named ? {} : { reopened: true, savedAs }) },
  };
}

/** Right after the session is made, synchronously, before the nextTick that forwards session-created: every
 *  window sees `pageId` on the first announcement, so none switches to the chat. */
export function pageChatStarted(info: SessionInfo, page: PageChatStart, resumeSessionId: string | undefined, setNativeNote: (id: string, note: string) => void, markStandIn: (id: string, name: string) => void): void {
  if (info.provider === 'native') setNativeNote(info.id, page.note);
  // WHY marked: an unmarked name reads as a title, and the chat would never be named for what it is about.
  if (page.standInName) markStandIn(info.id, page.standInName);
  // WHY no pageId on a reopened one: a window that sees it does not switch to the chat, and the person asked for this one.
  if (page.reopened) {
    void getPagesService()?.assistantChats.reopened(info.id, page.savedAs ?? resumeSessionId!)
      .catch((e) => log('WARN', 'Pages', 'could not remember the page chat', { error: String(e) }));
    return;
  }
  info.pageId = page.id;
  const provider = info.provider === 'native' || info.provider === 'antigravity' ? info.provider : 'claude';
  // Claude Code names its conversation later (its first hook event); the other two save theirs under the chat's own id.
  void getPagesService()?.assistantChats.started(page.id, info.id, provider, info.cwd, resumeSessionId ?? (provider !== 'claude' ? info.id : undefined))
    .catch((e) => log('WARN', 'Pages', 'could not remember the page chat', { error: String(e) }));
}

/** A request in a page's chat first saves the page as it is (the Versions list's "Before …"), and makes that chat
 *  the page's last one. WHY at the transcript's user line, for both runtimes: it is the one place every send path
 *  meets (window, phone, queue), and it comes before the model has run any tool. WHY the age check: a resumed
 *  conversation's earlier lines must not be taken for new requests. */
export function notePageRequest(event: TranscriptEvent): void {
  if (event.type !== 'user-message') return;
  const svc = getPagesService();
  const data = event.data as { text?: unknown } | undefined;
  const text = typeof data?.text === 'string' ? data.text : '';
  if (!svc || !text.trim() || (Number.isFinite(event.timestamp) && Date.now() - event.timestamp > 120_000)) return;
  void svc.assistantChats.used(event.sessionId)
    .then((pageId) => (pageId ? svc.versions.checkpoint(pageId, text) : false))
    .catch((e) => log('WARN', 'Pages', 'could not save a page version', { error: String(e) }));
}
