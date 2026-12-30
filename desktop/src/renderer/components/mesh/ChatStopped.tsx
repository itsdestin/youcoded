// The one chat fault nothing clears by itself: said in the open chat, with a bug report. Never on a Resume card.
import { useEffect, useState } from 'react';
import { isRemoteMode } from '../../platform';
import { ErrorState } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { chatStoppedWords } from './mesh-words';

export function ChatStoppedNotice({ chatId }: { chatId: string | null }) {
  const [stopped, setStopped] = useState<string | null>(null);
  const [report, setReport] = useState(false);
  useEffect(() => {
    // a browser on Remote access may not ask for chats; its narrow record (visitRecord) does not carry this fact
    if (!chatId || isRemoteMode()) return undefined;
    const ask = () => {
      void window.claude.mesh?.chats?.(chatId)
        .then((facts) => setStopped(facts.some((f) => f.chatId === chatId && f.syncStopped) ? chatId : null))
        .catch(() => { /* benign: the next poke asks again */ });
    };
    ask();
    return window.claude.mesh?.onNoticesChanged?.(ask);
  }, [chatId]);
  if (!chatId || stopped !== chatId) return null;
  return (
    <div className="px-2 sm:px-3 pb-1.5" data-chat-stopped="">
      <ErrorState variant="inline" message={chatStoppedWords.line} onReportBug={() => setReport(true)} />
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Chat', error: 'A chat stopped syncing: its file can no longer be followed (mesh chat-feed).' }} />
    </div>
  );
}
