// "Continue this chat here?" for a chat that is OPEN in this window but may take no message (another device has it, or
// the device it ran on was removed): the Resume list hides open chats, so the question is asked over the chat itself.
import { useEffect, useRef, useState } from 'react';
import { MeshPromptDialog, continueFailure, type MeshPrompt } from '../MeshChatBits';
import { resumeHere } from './MoveChat';
import { markUpdateNeeded } from '../../state/update-needed-tabs';
import { ResumeModelDialog } from '../ResumeModelDialog';
import { continueHereAsking, holdPick, setModelChooser, type ModelPick } from './model-ask';
import type { ModelBinding } from '../../../shared/provider-types';
import { confirmStarted } from './confirm-started';
import { continueWhenArrived } from './continue-wait';
import { TalkOnlyOfferFlow } from './TalkOnlyOffer';
import { reportContinueFailure } from './continue-failure';
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';

export default function ContinueAsk() {
  const [asked, setAsked] = useState<{ sessionId: string; prompt: MeshPrompt } | null>(null);
  // the project is missing here (or not synced): the same window "Continue here" opens elsewhere
  const [offer, setOffer] = useState<{ sessionId: string; chatId: string } | null>(null);
  // the one model chooser every "continue here" asks through (model-ask.ts)
  const [choose, setChoose] = useState<{ answer: (b: ModelPick | null) => void; claude: boolean } | null>(null);
  const [binding, setBinding] = useState<ModelBinding | null>(null);
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => { setModelChooser((answer, claude) => { setBinding(null); setModel(null); setChoose(answer ? { answer, claude: !!claude } : null); }); return () => setModelChooser(null); }, []);
  // the press being waited on; Cancel stops it
  const press = useRef({ stopped: false });
  useEffect(() => window.claude.on.sessionLive?.((e) => {
    if (e.kind === 'mesh-update-needed') { markUpdateNeeded(e.sessionId); return; }
    if (e.kind !== 'mesh-needs-continue') return;
    void window.claude.mesh?.chats().then((facts) => {
      const fact = facts.find((f) => f.chatId === e.chatId);
      if (fact) setAsked({ sessionId: e.sessionId, prompt: { kind: 'offline', fact, ask: true } });
    }, () => undefined /* benign: the next Enter asks again */);
  }), []);
  // the chat is restarted in its tab: the program running it holds only what it had before
  const restart = async (tab: string, chatId: string, r: MeshContinueResult) => {
    if (!r.ok || !r.resume) return;
    const resume = r.resume;
    if (await resumeHere(r.sessionId, resume, tab)) confirmStarted({ chatId }, r.sessionId, () => resumeHere(r.sessionId, resume));
  };
  if (choose) {
    if (choose.claude) {
      return <ResumeModelDialog layer={3} binding={null} onBinding={setBinding} onCancel={() => choose.answer(null)} onResume={async () => undefined}
        claude={{ model, onModel: setModel, onResume: () => { if (model) choose.answer({ model }); } }} />;
    }
    return <ResumeModelDialog layer={3} binding={binding} onBinding={setBinding} onCancel={() => choose.answer(null)} onResume={async (b) => { choose.answer({ binding: b }); }}
      onManageModels={() => { choose.answer(null); window.dispatchEvent(new CustomEvent('youcoded:open-model-providers')); }} />;
  }
  if (offer) {
    const { sessionId: tab, chatId } = offer;
    return <TalkOnlyOfferFlow target={{ chatId }} sessionId={tab} onClose={() => setOffer(null)} onStarted={(r) => { void restart(tab, chatId, r); }} onFailed={(failure) => reportContinueFailure(failure, 'ContinueAsk')} />;
  }
  if (!asked) return null;
  const { sessionId, prompt } = asked;
  const chat = { chatId: prompt.fact.chatId };
  const fail = (failure: Parameters<typeof continueFailure>[0]) => setAsked({ sessionId, prompt: { ...prompt, busy: false, failure: continueFailure(failure, prompt.fact.deviceName) } });
  const go = async () => {
    const mine = press.current = { stopped: false };
    setAsked({ sessionId, prompt: { ...prompt, busy: true, failure: undefined } });
    const r = await continueWhenArrived(async (press) => continueHereAsking({ ...chat, press }).catch(() => undefined /* benign: said below as an unknown failure */), {
      stopped: () => mine.stopped, cancel: (press, look) => window.claude.mesh?.cancelMove?.({ chatId: chat.chatId, press, look }), handedOver: () => setAsked((a) => (a && !a.prompt.tooLate ? { ...a, prompt: { ...a.prompt, tooLate: true } } : a)),
      // (a popup closed after the hand-over stays closed while the chat is finished)
      waiting: () => { if (!mine.stopped) setAsked((a) => a && { ...a, prompt: { ...a.prompt, busy: true, waiting: true, failure: undefined } }); },
    });
    if (r === 'stopped') return;
    if (r && !r.ok && r.failure.reason === 'cancelled') { setAsked(null); return; }
    if (!r?.ok && r?.failure?.reason === 'project-missing') { setAsked(null); setOffer({ sessionId, chatId: chat.chatId }); return; }
    if (!r?.ok) return fail(r?.failure ?? { reason: 'error' });
    setAsked(null);
    await restart(sessionId, chat.chatId, r);
  };
  return <MeshPromptDialog prompt={prompt} onContinue={() => { void go(); }} onClose={() => { press.current.stopped = true; holdPick(chat.chatId, null); setAsked(null); }} />;
}
