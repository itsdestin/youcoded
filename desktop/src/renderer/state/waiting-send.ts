// waiting-send.ts — sends a past chat's waiting message (past-chat-reader.ts) once the chat has opened while a DIFFERENT chat is on screen.
//
// WHY: the one message box belongs to the chat on screen, and it is what sends a waiting message. A chat that opens without taking the screen
// (the person moved on) has no box, so the message would sit unsent until somebody looked at it. The same checks and the same senders apply.
import type { SessionProvider } from '../../shared/types';
import type { ChatAction, SessionChatState } from './chat-types';
import { buildOutgoingMessage } from '../components/outgoing-message';
import { getNativeStartup } from './native-startup-store';
import { nativeStartupBlocked } from '../../shared/native-startup';
import { isClaudeCode } from '../../shared/session-capabilities';
import { reportSendFailure } from './native-send-copy';
import { isAppCommandInAgyChat } from './agy-slash-commands';
import { peekFirstMessage, takeFirstMessage, type HeldMessage } from './past-chat-reader';
import { sendBlock } from './pty-input-gate';
import { canDrawSendNow, retainFailedOutgoing, sendToClaudeCode, sendToNative } from './submit-outgoing';

interface OffScreenChat {
  tabId: string;
  provider: SessionProvider | undefined;
  session: SessionChatState | undefined;
  dispatch: (action: ChatAction) => void;
  toast: (message: string) => void;
  /** The message could not go out: its words belong in this chat's box. */
  giveBack: (message: HeldMessage) => void;
}

export function sendWaitingOffScreen({ tabId, provider, session, dispatch, toast, giveBack }: OffScreenChat): void {
  const held = peekFirstMessage(tabId);
  if (!held) return;
  if (nativeStartupBlocked(getNativeStartup(tabId))) return; // a built-in chat that is not ready yet (no other kind has a startup state): it goes out when it is, or when looked at
  // WHY left waiting: a slash command acts on the screen it is typed in (menus, pickers), so it runs when the chat is opened. In an Antigravity
  // chat that is only the few YouCoded answers itself (Compact, Clear, the usage card), which agy must never get as a message; the rest are agy's.
  if (provider === 'antigravity' ? isAppCommandInAgyChat(held.words) : held.words.trimStart().startsWith('/')) return;
  takeFirstMessage(tabId);
  const outgoing = buildOutgoingMessage(held.words, held.paths);
  if (!outgoing) return;
  if ((isClaudeCode(provider) && sendBlock(session, tabId)) || window.claude.session.canSend?.() === false) {
    dispatch({ type: 'SEND_DISCARD', sessionId: tabId, sendId: held.sendId });
    giveBack(held);
    return;
  }
  const send = { sessionId: tabId, provider, ptyText: outgoing.ptyText, content: outgoing.content, paths: held.paths, dispatch };
  if (isClaudeCode(provider)) {
    sendToClaudeCode({ ...send, originalText: held.words, drawNow: canDrawSendNow(session), sendId: held.sendId });
    return;
  }
  void sendToNative({ ...send, sendId: held.sendId, midTurn: provider === 'antigravity' && !canDrawSendNow(session) }).then((out) => {
    if (out.status !== 'failed') return;
    reportSendFailure(tabId, out.result, toast);
    retainFailedOutgoing(send, out); // stays in the chat as a message that was not sent, as any send does whose chat is off screen
  });
}
