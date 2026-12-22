// The computer asking this window before it closes (running chats would end).
import { useState, useEffect, useCallback } from 'react';

export function useQuitPrompt() {
  // The computer asks when a window with running chats is closed (or on restart to update). `requestId` matches the answer to
  // its question.
  const [quitPrompt, setQuitPrompt] = useState<{ requestId: string; sessions: number; reason?: 'update' } | null>(null);
  useEffect(() => {
    const api = window.claude.window;
    return api?.onCloseRequest?.((req: { requestId: string; sessions: number; reason?: 'update' }) => setQuitPrompt(req)) ?? undefined;
  }, []);
  useEffect(() => {
    // Quitting the whole app settles the question, so the dialog is closed; only the matching request.
    const api = window.claude.window;
    return api?.onCloseRequestCancelled?.((payload: { requestId: string }) => {
      setQuitPrompt((cur) => (cur && cur.requestId === payload.requestId ? null : cur));
    }) ?? undefined;
  }, []);
  const answerClose = useCallback((answer: { close: boolean; reopen?: boolean }) => {
    setQuitPrompt((cur) => {
      if (cur) window.claude.window?.answerClose?.({ requestId: cur.requestId, ...answer });
      return null;
    });
  }, []);

  return { quitPrompt, setQuitPrompt, answerClose };
}
