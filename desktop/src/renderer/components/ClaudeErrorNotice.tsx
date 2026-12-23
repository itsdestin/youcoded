import { useState } from 'react';
import { Button } from './ui';
import { ChatNoticeBubble } from './ChatNoticeBubble';
import { BugReportPopup } from './development/BugReportPopup';
import { useChatDispatch, useChatStore } from '../state/chat-context';
import { canDrawSendNow, sendToClaudeCode } from '../state/submit-outgoing';
import { canPtySend, pendingInteractionRefusalCopy, sendBlock } from '../state/pty-input-gate';
import { refusedWhileDisconnected } from '../state/not-connected';
import { announce } from '../utils/announce';

/** Claude Code's own error reply on the latest turn: its words unchanged, and ways on. */
export function ClaudeErrorNotice({ sessionId, words }: { sessionId: string; words: string }) {
  const [reporting, setReporting] = useState(false);
  const dispatch = useChatDispatch();
  const store = useChatStore();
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
      <ChatNoticeBubble tone="danger" line={<span className="whitespace-pre-wrap break-words select-text">{words}</span>}
        buttons={<>
          <Button size="sm" variant="secondary" onClick={() => setReporting(true)}>Report bug</Button>
          <Button size="sm" onClick={tryAgain}>Try again</Button>
        </>} />
      <BugReportPopup open={reporting} onClose={() => setReporting(false)} context={{ surface: 'Chat', error: words }} />
    </>
  );
}
