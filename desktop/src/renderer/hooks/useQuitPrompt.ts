// The computer asking this window before it closes (running chats would end).
import { useState, useEffect, useCallback } from 'react';

export function useQuitPrompt() {
  // Asked on close with running chats, or on restart to update; `requestId` pairs the answer.
  const [quitPrompt, setQuitPrompt] = useState<{ requestId: string; sessions: number; reason?: 'update' | 'restart'; unsynced?: boolean | 'files' } | null>(null);
  useEffect(() => {
    const api = window.claude.window;
    return api?.onCloseRequest?.((req: { requestId: string; sessions: number; reason?: 'update' | 'restart'; unsynced?: boolean | 'files' }) => setQuitPrompt(req)) ?? undefined;
  }, []);
  useEffect(() => {
    // Quitting the whole app settles the question, so the dialog is closed; only the matching request.
    const api = window.claude.window;
    return api?.onCloseRequestCancelled?.((payload: { requestId: string }) => {
      setQuitPrompt((cur) => (cur && cur.requestId === payload.requestId ? null : cur));
    }) ?? undefined;
  }, []);
  const answerClose = useCallback((answer: { close: boolean }) => {
    setQuitPrompt((cur) => {
      if (cur) window.claude.window?.answerClose?.({ requestId: cur.requestId, ...answer });
      return null;
    });
  }, []);

  return { quitPrompt, setQuitPrompt, answerClose };
}
