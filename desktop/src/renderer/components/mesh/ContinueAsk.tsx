// "Continue this chat here?" for a chat that is OPEN in this window but may take no message (another device has it, or
// the device it ran on was removed): the Resume list hides open chats, so the question is asked over the chat itself.
import { useEffect, useState } from 'react';
import { MeshPromptDialog, continueFailure, type MeshPrompt } from '../MeshChatBits';
import { resumeHere } from './MoveChat';
import { confirmStarted } from './confirm-started';

export default function ContinueAsk() {
  const [asked, setAsked] = useState<{ sessionId: string; prompt: MeshPrompt } | null>(null);
  useEffect(() => window.claude.on.sessionLive?.((e) => {
    if (e.kind !== 'mesh-needs-continue') return;
    void window.claude.mesh?.chats().then((facts) => {
      const fact = facts.find((f) => f.chatId === e.chatId);
      if (fact) setAsked({ sessionId: e.sessionId, prompt: { kind: 'offline', fact, ask: true } });
    }, () => undefined /* benign: the next Enter asks again */);
  }), []);
  if (!asked) return null;
  const { sessionId, prompt } = asked;
  const chat = { chatId: prompt.fact.chatId };
  const fail = (failure: Parameters<typeof continueFailure>[0]) => setAsked({ sessionId, prompt: { ...prompt, busy: false, failure: continueFailure(failure, prompt.fact.deviceName) } });
  const go = async () => {
    setAsked({ sessionId, prompt: { ...prompt, busy: true, failure: undefined } });
    const r = await window.claude.mesh?.continueHere(chat).catch(() => undefined /* benign: said below as an unknown failure */);
    if (!r?.ok) return fail(r?.failure ?? { reason: 'error' });
    setAsked(null);
    // the chat is restarted in its tab: the program running it holds only what it had before
    const resume = r.resume;
    if (resume && await resumeHere(r.sessionId, resume, sessionId)) confirmStarted(chat, r.sessionId, () => resumeHere(r.sessionId, resume));
  };
  return <MeshPromptDialog prompt={prompt} onContinue={() => { void go(); }} onClose={() => setAsked(null)} />;
}
