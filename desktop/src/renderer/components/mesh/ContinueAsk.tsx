// "Continue this chat here?" asked over whatever is on screen: for a chat OPEN in this window that may take no message (another device has it, or
// the device it ran on was removed), and for one opened from another screen whose computer is off (resume-elsewhere.ts).
import { useEffect, useRef, useState } from 'react';
import { getWatchState, useWatchState } from '../../state/watch-state';
import { MeshPromptDialog, continueFailure, resumeRoute, type MeshPrompt } from '../MeshChatBits';
import { setElsewhereAsker, type ElsewhereQuestion } from './resume-elsewhere';
import { resumeHere, SignInHere } from './MoveChat';
import { refusedHere } from './refused-here';
import { markUpdateNeeded } from '../../state/update-needed-tabs';
import { ResumeModelDialog } from '../ResumeModelDialog';
import { continueHereAsking, keepModelPick, setModelChooser, type ModelPick } from './model-ask';
import type { ModelBinding } from '../../../shared/provider-types';
import { confirmStarted } from './confirm-started';
import { continueWhenArrived, stopFlag } from './continue-wait';
import { TalkOnlyOfferFlow } from './TalkOnlyOffer';
import { reportContinueFailure } from './continue-failure';
import { announce } from '../../utils/announce';
import { isPending, isWait, startPending, usePending, type PendingAttempt } from './pending-move';
import { MoveWaits } from './MoveWaits';
import { moveWords } from './mesh-words';
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';

// `quiet`: nothing to ask (its computer was removed), so nothing is shown unless there is something to say
type Asked = { sessionId?: string; prompt: MeshPrompt; quiet?: boolean };
// what one question (and its wait) is about
const keyOf = (a: Asked): string => a.sessionId ?? a.prompt.fact.chatId;

export default function ContinueAsk() {
  // no sessionId: the chat has no tab here yet
  const [asked, setAsked] = useState<Asked | null>(null);
  const [signInStop, setSignInStop] = useState<false | 'signed-out' | 'claude-missing'>(false);
  // the project is missing here (or not synced): the same window "Continue here" opens elsewhere
  const [offer, setOffer] = useState<{ sessionId?: string; chatId: string } | null>(null);
  // the one model chooser every "continue here" asks through (model-ask.ts)
  const [choose, setChoose] = useState<{ answer: (b: ModelPick | null) => void; claude: boolean } | null>(null);
  const [binding, setBinding] = useState<ModelBinding | null>(null);
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => { setModelChooser((answer, claude) => { setBinding(null); setModel(null); setChoose(answer ? { answer, claude: !!claude } : null); }); return () => setModelChooser(null); }, []);
  // a chat whose computer is off, pressed on another screen: asked here, over that screen
  const [elsewhere, setElsewhere] = useState<(ElsewhereQuestion & { kind: 'offline' | 'away' }) | null>(null);
  useEffect(() => {
    setElsewhereAsker((q) => {
      const kind = resumeRoute(q.fact); if (kind !== 'offline' && kind !== 'away') return false;
      // a removed computer runs nothing: the chat is simply resumed here, like any ended chat
      if (kind === 'offline' && q.fact.needsContinue === 'removed') {
        const id = q.fact.chatId;
        q.go();
        // WHY guarded and said: no popup holds the screen here, so the same press again would start the chat twice
        announce('Resuming…');
        if (!bringing.current.has(id) && !isPending(id)) {
          bringing.current.add(id);
          void goRef.current?.({ prompt: { kind, fact: q.fact }, quiet: true }).finally(() => bringing.current.delete(id));
        }
        return true;
      }
      setElsewhere({ ...q, kind }); return true;
    });
    return () => setElsewhereAsker(null);
  }, []);
  const bringing = useRef(new Set<string>());
  const goRef = useRef<((at: Asked) => Promise<void>) | null>(null);
  // the press being waited on; Cancel stops it
  const press = useRef(stopFlag());
  // the press whose question went away because the chat arrived by another route
  const overtaken = useRef<object | null>(null);
  // WHY by the tab: the question is about a tab that takes no message. Once that tab stops being a watched one, or a session starts or ends under it, the question has been answered elsewhere.
  const tab = asked?.sessionId ?? offer?.sessionId;
  const watched = !!useWatchState(tab);
  const wasWatched = useRef<string | null>(null);
  const dismiss = useRef<() => void>(() => undefined);
  dismiss.current = () => { overtaken.current = press.current; choose?.answer(null); setAsked(null); setOffer(null); };
  useEffect(() => {
    if (watched) wasWatched.current = tab ?? null;
    else if (tab && wasWatched.current === tab) { wasWatched.current = null; dismiss.current(); }
  }, [watched, tab]);
  useEffect(() => {
    if (!tab) return undefined;
    const gone = (id: unknown): void => { if (id === tab) dismiss.current(); };
    const born = (info: { id?: string }): void => { if (info?.id === tab) dismiss.current(); };
    const a = window.claude.on.sessionDestroyed?.(gone);
    const b = window.claude.on.sessionCreated?.(born);
    return () => { if (a) window.claude.off('session:destroyed', a as never); if (b) window.claude.off('session:created', b as never); };
  }, [tab]);
  useEffect(() => window.claude.on.sessionLive?.((e) => {
    if (e.kind === 'mesh-update-needed') { markUpdateNeeded(e.sessionId); return; }
    if (e.kind !== 'mesh-needs-continue') return;
    void window.claude.mesh?.chats().then((facts) => {
      const fact = facts.find((f) => f.chatId === e.chatId);
      if (fact) setAsked({ sessionId: e.sessionId, prompt: { kind: 'offline', fact, ask: true } });
    }, () => undefined /* benign: the next Enter asks again */);
  }), []);
  // the chat is restarted in its tab: the program running it holds only what it had before
  const restart = async (tab: string | undefined, chatId: string, r: MeshContinueResult) => {
    if (!r.ok || !r.resume) return;
    const resume = r.resume;
    if (await resumeHere(r.sessionId, resume, tab)) confirmStarted({ chatId }, r.sessionId, () => resumeHere(r.sessionId, resume));
  };
  const pending = usePending(asked ? keyOf(asked) : '');
  // The tries after the first, with no popup: the chat starts by itself, and only a real failure is said.
  const again = (at: Asked, flag: ReturnType<typeof stopFlag>, wasThere: boolean): PendingAttempt => async () => {
    const { sessionId } = at, chat = { chatId: at.prompt.fact.chatId };
    // a chat that arrived by another route has nothing left to ask
    if (wasThere && sessionId && !getWatchState(sessionId)) return 'finished';
    const r = await continueWhenArrived(async (press) => continueHereAsking({ ...chat, press }).catch(() => undefined /* benign: said below as an unknown failure */), {
      flag, cancel: (press, look) => window.claude.mesh?.cancelMove?.({ chatId: chat.chatId, press, look }), waiting: () => undefined,
    });
    if (r === 'stopped' || (r && !r.ok && r.failure.reason === 'cancelled')) return 'finished';
    if (r && !r.ok && isWait(r.failure)) return 'retry';
    setAsked((a) => (a && keyOf(a) === keyOf(at) ? null : a));
    if (!r?.ok && r?.failure?.reason === 'project-missing') setOffer({ sessionId, chatId: chat.chatId });
    else if (!r?.ok) reportContinueFailure(r?.failure ?? { reason: 'error' }, 'ContinueAsk');
    else await restart(sessionId, chat.chatId, r);
    return 'finished';
  };
  const go = async (at: Asked) => {
    const { sessionId, prompt } = at, chat = { chatId: prompt.fact.chatId };
    const { quiet } = at;
    const fail = (failure: Parameters<typeof continueFailure>[0]) => setAsked({ sessionId, quiet, prompt: { ...prompt, busy: false, failure: continueFailure(failure, prompt.fact.deviceName) } });
    const mine = press.current = stopFlag();
    setAsked({ sessionId, quiet, prompt: { ...prompt, busy: true, failure: undefined } });
    // WHY only without a tab: such a chat must not be taken over by a computer that then cannot run it (the Resume list asks the same)
    const why = sessionId ? null : await refusedHere(chat.chatId);
    if (mine.stopped) return;
    if (why) {
      keepModelPick(chat.chatId, null); setAsked(null);
      if (why === 'signed-out' || why === 'claude-missing') setSignInStop(why); else reportContinueFailure({ reason: why as never }, 'ContinueAsk');
      return;
    }
    const r = await continueWhenArrived(async (press) => continueHereAsking({ ...chat, press }).catch(() => undefined /* benign: said below as an unknown failure */), {
      flag: mine, cancel: (press, look) => window.claude.mesh?.cancelMove?.({ chatId: chat.chatId, press, look }), handedOver: () => setAsked((a) => (a && !a.prompt.tooLate ? { ...a, prompt: { ...a.prompt, tooLate: true } } : a)),
      // (a popup closed after the hand-over stays closed while the chat is finished)
      waiting: () => { if (!mine.stopped) setAsked((a) => a && { ...a, prompt: { ...a.prompt, busy: true, waiting: true, failure: undefined } }); },
    });
    if (r === 'stopped') return;
    // the chat is here: a refusal answered after it arrived is not shown
    if (overtaken.current === mine && !r?.ok) return;
    if (r && !r.ok && r.failure.reason === 'cancelled') { setAsked(null); return; }
    if (!r?.ok && r?.failure?.reason === 'project-missing') { setAsked(null); setOffer({ sessionId, chatId: chat.chatId }); return; }
    if (r && !r.ok && isWait(r.failure)) {
      setAsked({ sessionId, prompt: { ...prompt, busy: false, failure: undefined } });
      startPending(keyOf(at), again(at, mine, !!(sessionId && getWatchState(sessionId))), undefined, () => { mine.stopped = true; keepModelPick(chat.chatId, null); });
      return;
    }
    if (!r?.ok) return fail(r?.failure ?? { reason: 'error' });
    setAsked(null);
    await restart(sessionId, chat.chatId, r);
  };
  goRef.current = go;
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
    return <TalkOnlyOfferFlow target={{ chatId }} sessionId={tab ?? null} onClose={() => setOffer(null)} onStarted={(r) => { void restart(tab, chatId, r); }} onFailed={(failure) => reportContinueFailure(failure, 'ContinueAsk')} />;
  }
  if (elsewhere) {
    return <MeshPromptDialog prompt={{ kind: elsewhere.kind, fact: elsewhere.fact }} onContinue={() => {
      const at: Asked = { prompt: { kind: 'offline', fact: elsewhere.fact } };
      setElsewhere(null); elsewhere.go(); setAsked(at);
      // already being waited for: the wait is what shows
      if (!isPending(keyOf(at))) void go(at);
    }} onClose={() => { setElsewhere(null); elsewhere.cancel(); }} />;
  }
  if (signInStop) return <SignInHere missing={signInStop === 'claude-missing'} onClose={() => setSignInStop(false)} />;
  if (!asked) return null;
  const { prompt } = asked;
  if (asked.quiet && prompt.busy && !prompt.waiting && !prompt.tooLate) return null;
  // one wait per chat: asked again while it waits, the wait is what shows
  if (pending && !prompt.busy) return <MoveWaits chatKey={keyOf(asked)} title={moveWords.here} onOk={() => setAsked(null)} />;
  return <MeshPromptDialog prompt={prompt} onContinue={() => { void go(asked); }} onClose={() => { press.current.stopped = true; keepModelPick(prompt.fact.chatId, null); setAsked(null); }} />;
}
