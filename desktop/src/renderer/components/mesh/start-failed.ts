// start-failed.ts — what the window keeps and shows when THIS device could not start a chat it had just taken from another one.
import { appendDraft } from '../../state/chat-draft';
import { isRemoteMode } from '../../platform';
import { reportFailure } from '../../utils/report-failure';
import { openAfterMove } from './open-after-move';
import { tabRunsChat } from '../../../shared/chat-identity';

export interface Words { text: string; paths: string[] }

/** The typed-but-unsent words "Continue here" carried to the new tab, by the chat's conversation id. WHY kept: the new tab goes away when its program exits, and the words went with it (review). */
const carried = new Map<string, Words>();
export function noteCarried(conversationId: string, words: Words): void { if (words.text || words.paths.length) carried.set(conversationId, words); }
export function takeCarried(conversationId: string): Words | undefined { const w = carried.get(conversationId); carried.delete(conversationId); return w; }

/** The chat went back to the device it came from: this window watches it there, like after any other hand-over, with the carried words in its box. */
export async function showWhereItRuns(chatId: string, words?: Words): Promise<void> {
  const mesh = window.claude?.mesh;
  // WHY not from a visiting browser: it may not open a chat on another computer; its watched tab follows the chat there by itself
  if (!mesh || isRemoteMode()) return;
  const r = await openAfterMove({ openChat: (c) => mesh.openChat(c, true) }, chatId);
  if (r && r !== 'cancelled') { if (words && r.sessionId) appendDraft(r.sessionId, words.text, words.paths); return; }
  reportFailure({ what: 'show the chat on the other device (open it from the Resume list)', cause: 'the chat did not open in time', where: 'start-failed.showWhereItRuns', show: 'toast' });
}

/** A second try worked: the words go into the tab that now runs the chat here. */
export async function putBackInHere(conversationId: string, words: Words): Promise<void> {
  try {
    const list = ((await window.claude.session.list()) ?? []) as Array<{ id: string; resumeSessionId?: string; chatId?: string; status?: string }>;
    const tab = list.find((s) => s.status !== 'destroyed' && tabRunsChat(s, conversationId));
    if (tab) appendDraft(tab.id, words.text, words.paths);
    else carried.set(conversationId, words);
  } catch (cause) { carried.set(conversationId, words); reportFailure({ what: 'put your typed words back in the box', cause, where: 'start-failed.putBackInHere', show: 'log-only' }); }
}
