import { useState } from 'react';
import { Button } from './ui';
import { ChatNoticeBody } from './ChatNoticeBubble';
import { BugReportPopup } from './development/BugReportPopup';
import { useChatDispatch, useChatStore, useSessionSelector } from '../state/chat-context';
import { canDrawSendNow, sendToClaudeCode } from '../state/submit-outgoing';
import { canPtySend, pendingInteractionRefusalCopy, sendBlock } from '../state/pty-input-gate';
import { refusedWhileDisconnected } from '../state/not-connected';
import { announce } from '../utils/announce';

/** Claude Code's own error reply on the latest turn: its words unchanged, and ways on. Drawn inside the reply's bubble,
 *  so the thinking, skills and time around the words stay. */
export function ClaudeErrorNotice({ sessionId, words, findIndex }: { sessionId: string; words: string; findIndex: number }) {
  const [reporting, setReporting] = useState(false);
  const dispatch = useChatDispatch();
  const store = useChatStore();
  // Nothing can be sent to a program that has quit; the ended notice below offers the way back.
  const ended = useSessionSelector(sessionId, (s) => s.attentionState === 'session-died', false);
  const tryAgain = () => {
    if (refusedWhileDisconnected()) return;
    const chat = store.getState().get(sessionId);
    // The same gates as the message box: never type over a question, nor into a program that has quit.
    if (!canPtySend({ provider: 'claude' }, chat)) return;
    if (sendBlock(chat, sessionId)) { announce(pendingInteractionRefusalCopy()); return; }
    sendToClaudeCode({ sessionId, provider: 'claude', ptyText: 'continue', content: 'continue', paths: [], dispatch, drawNow: canDrawSendNow(chat) });
  };
  return (
    <>
      <ChatNoticeBody line={<span data-message-find-body={findIndex} className="whitespace-pre-wrap break-words select-text">{words}</span>}
        buttons={<>
          <Button size="sm" variant="secondary" onClick={() => setReporting(true)}>Report bug</Button>
          {!ended && <Button size="sm" onClick={tryAgain}>Try again</Button>}
        </>} />
      <BugReportPopup open={reporting} onClose={() => setReporting(false)} context={{ surface: 'Chat', error: words }} />
    </>
  );
}
