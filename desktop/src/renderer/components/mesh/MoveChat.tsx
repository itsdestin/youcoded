// MoveChat.tsx — picking a device in the chat's device menu (watching deck 2, T-3..T-5, Destin 2026-12-07): "a confirmation popup that explains consequences of moving, if any".
// One popup for both directions: "Continue here" (bring the chat to THIS device) and "Move to <device>" (send it to ANOTHER device that is on). It is the shared one-job card
// (title, short words, buttons stacked with the main one on top, Cancel), the same shell as Switch model and the Resume list's "Phone is offline".
//
// WHAT THE POPUP SAYS comes only from things that are true for THIS chat NOW (mesh-words.ts `moveLines`): the reply running, the commands and helpers running (read from the window's own
// chat state) and whether the project's files are shared. Nothing else is ever listed.
// A REPLY STILL BEING WRITTEN does not block (owner: "The switch waits for a running reply to end"): the button works and the move happens by itself when the reply ends (pending-move.ts). Reopening the popup
// shows the wait with OK (leave it waiting) and Cancel (drop it), in place of any question (MoveWaits.tsx).
// THE OTHER DEVICE LACKS THE CHAT'S MODEL: for a Claude Code chat the app's own model picker is offered and the pick travels with the move; for an assistant chat it stays a plain refusal (see report).
//
// AFTER A MOVE: the other device now owns the chat. This window ends its own copy (a chat that ran here), opens the chat the way any chat on another device is opened (mesh:open-chat),
// and closes the old watched copy (a chat that ran on a third device). A failure is the standard error with Try again, named through `failureWords`.
import { SendAwayOffer } from './SendAwayOffer';
import { followCopyThere } from './copy-there';
import { getCopy, setSwitching } from '../../state/project-copy';
import { deviceNoun } from '../../platform';
import { continueHereAsking, keepModelPick } from './model-ask';
import { ResumeModelDialog } from '../ResumeModelDialog';
import type { ModelBinding } from '../../../shared/provider-types';
import { StatusStrip } from '../ui/StatusStrip';
import { continueWhenArrived, stopFlag } from './continue-wait';
import { startSignIn } from '../../state/provider-sign-in-store';
import { reportFailure } from '../../utils/report-failure';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Dialog, FieldError, OneJobCard, OneJobText } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useChatStore } from '../../state/chat-context';
import { backgroundCommandList } from '../../state/background-commands';
import { useSpecialistSummary } from '../../hooks/useSpecialists';
import { clearNotSent } from '../../state/watch-not-sent';
import { getWatchState, type WatchState } from '../../state/watch-state';
import { shareDraft } from '../../state/chat-draft';
import { resumeModelArg } from '../../../shared/model-ids';
import type { MeshContinueResult, MeshDeviceRow, MeshFailure, MeshMoveFacts, MeshResumeTarget } from '../../../shared/mesh-devices-types';
import { FailureNotice } from './DevicesViews';
import ModelPicker from '../model/ModelPicker';
import { failureWords, moveLines, moveWords as M, type MoveSituation, stuckWords, watchWords } from './mesh-words';
import { useReach } from './reach';
import { cancelPending, isWait, startPending, usePending, type PendingAttempt } from './pending-move';
import { MoveWaits } from './MoveWaits';
import { TalkOnlyOfferFlow, type OfferTarget } from './TalkOnlyOffer';
import { useWatchedFact } from './watched-fact';
import { reportContinueFailure } from './continue-failure';
import { openAfterMove } from './open-after-move';
import { confirmStarted } from './confirm-started';
import { byKind } from '../../../shared/mesh-chat-kind';

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/**
 * Resume a chat that is this device's now, through the app's own resume (App.tsx handleResumeSession, the call the Resume list makes), under the id the engine gave,
 * with the chat's own last model. `replace` is the watched copy; App closes it once the local chat is up. Resolves to whether the local chat started.
 */
export function resumeHere(claudeSessionId: string, t: MeshResumeTarget, replace?: string): Promise<boolean> {
  return new Promise((resolve) => {
    window.dispatchEvent(new CustomEvent('youcoded:resume-here', { detail: {
      claudeSessionId, projectSlug: t.projectSlug, projectPath: t.projectPath, provider: t.provider,
      model: t.provider === 'claude' ? resumeModelArg(t.model) : undefined,
      binding: t.binding, replaceSessionId: replace, onResult: resolve,
    } }));
  });
}

/** What the window itself knows about the chat, LIVE: a reply being written, commands and helpers still running. The popup follows it, so a reply that finishes while the popup is open enables its button by itself. */
function useRunningFacts(sessionId: string): { replyRunning: boolean; commandsRunning: number; helpersRunning: number } {
  const store = useChatStore();
  const helpers = useSpecialistSummary(sessionId).working;
  const sub = useCallback((cb: () => void) => store.subscribeSession(sessionId, cb), [store, sessionId]);
  const replyRunning = useSyncExternalStore(sub, () => !!store.getSession(sessionId).isThinking);
  // WHY a command that belongs to a helper is not counted a second time: the helper line already says the helper's work stops.
  const commandsRunning = useSyncExternalStore(sub, () => backgroundCommandList(store.getSession(sessionId)).filter((c) => c.status === 'running' && !c.ownerHelper && !c.viewOnly).length);
  return { replyRunning, commandsRunning, helpersRunning: helpers };
}


/** The steps after the person confirms "Move to <device>", with no screen in them so they can be tested: ask the engine to move, open the chat on the other device, then close this window's old copy.
 *  WHY it never stops because the popup is gone (it used to, and the window was left on "No active session" with the chat shown nowhere): the move ENDS the chat's session on this device, which removes this popup's own
 *  chat view and unmounts the popup in the middle of these calls. Everything below is plain calls and runs to its end; `shown()` only decides whether a failure can be drawn in the popup. */
export interface FollowMoveDeps {
  moveChat: () => Promise<{ ok: true; chatId: string } | { ok: false; failure: MeshFailure }>;
  openChat: (chatId: string) => Promise<{ ok: true; sessionId?: string } | { ok: false; reason: string }>;
  /** Carry this window's typed-but-unsent text to the chat's new view (the tab `openChat` made); called BEFORE `destroyOld`. Nothing is sent. */
  carryDraft?: (toSessionId: string) => void;
  destroyOld: () => void;
  /** The tab the move was asked from. */
  oldSessionId?: string;
  shown: () => boolean;
  tries?: number; gapMs?: number;
  /** True once the person closed the move's popup/pill or started a newer move of this chat: the retries stop and nothing more is opened or closed. */
  cancelled?: () => boolean;
  onMoveFailed: (failure: MeshFailure) => void;
  onOpenFailed: (chatId: string, popupStillShown: boolean) => void;
  onDone: () => void;
}
// WHY not exported: only followMove below uses it; knip counts a dormant export as dead code.
// One live follow per tab: a newer move of the same tab (or the person cancelling the wait) makes an older follow's token stale.
const followTokens = new Map<string, number>();
function cancelFollow(key: string): void { followTokens.set(key, (followTokens.get(key) ?? 0) + 1); }
function newFollow(key: string): () => boolean { cancelFollow(key); const mine = followTokens.get(key); return () => followTokens.get(key) !== mine; }
export async function followMove(d: FollowMoveDeps, moved?: { chatId: string }): Promise<void> {
  let chatId = moved?.chatId;
  if (!chatId) {
    let r: Awaited<ReturnType<FollowMoveDeps['moveChat']>>;
    try { r = await d.moveChat(); } catch { r = { ok: false, failure: { reason: 'error' } }; }
    // WHY reported even when the popup is gone: a move that was waiting for a reply to end runs with the popup closed, and its failure must still reach the person (the caller shows it in the popup or as the app's notice)
    if (!r.ok) { d.onMoveFailed(r.failure); return; }
    chatId = r.chatId;
  }
  const opened = await openAfterMove(d, chatId);
  if (opened === 'cancelled') return;
  if (!opened) { d.onOpenFailed(chatId, d.shown()); return; }
  // WHY the typed-but-unsent text moves BEFORE the old tab closes (two-computer run 10: it was lost with the tab): the box that held it keeps it, now in the chat's new view. Nothing is sent.
  if (opened.sessionId) { try { d.carryDraft?.(opened.sessionId); } catch (cause) { reportFailure({ what: 'keep the typed text for the moved chat', cause, where: 'MoveChat.followMove', show: 'log-only' }); } }
  // WHY the old copy is closed only after the new one is open: a failed open leaves the person's only view of the chat in place.
  // WHY not when the new view has the old tab's id (a built-in chat keeps one id on every computer): closing "the old copy" closed the chat's only tab
  // (an already-shown tab is swapped in by the app's own hand-over notice)
  if (!opened.alreadyShown && !(opened.sessionId && opened.sessionId === d.oldSessionId)) d.destroyOld();
  if (d.shown()) d.onDone();
}

/** The files are on the other device: move the chat. Its strip keeps saying the switch waits until the move ends, and dismissing the strip gives it up. */
async function moveWhenCopied(chat: string, sessionId: string, move: PendingAttempt, giveUp: () => void): Promise<void> {
  const over = (): void => setSwitching(chat, undefined);
  if (await move() !== 'retry') return over();
  startPending(sessionId, async () => {
    if (getCopy(chat)?.switching !== 'waiting-move') return 'finished';
    const r = await move();
    if (r === 'finished') over();
    return r;
  }, undefined, () => { giveUp(); over(); });
}

type Step =
  | { kind: 'checking' }
  | { kind: 'ask'; facts: MeshMoveFacts | null }
  | { kind: 'busy' }
  /** "Continue here" was pressed and the chat's messages are still arriving: the popup can still be left. */
  | { kind: 'arriving' }
  | { kind: 'failed'; failure: MeshFailure; again: 'move' | 'open'; chatId?: string };

export interface MoveDialogProps {
  sessionId: string;
  /** Present when the chat runs on another device (this window only watches it). */
  watch: WatchState | undefined;
  devices: MeshDeviceRow[];
  /** The device the person picked. */
  target: MeshDeviceRow;
  onClose: () => void;
}

export function MoveDialog({ sessionId, watch, devices, target, onClose }: MoveDialogProps) {
  const fromHere = !watch;
  const toHere = target.isThis;
  const running = useRunningFacts(sessionId);
  // Lines of the chat this device knows it is missing. WHY asked here and not passed in: the popup opens from several places and all must say it
  const behindBy = useWatchedFact(watch?.chatId, watch?.version)?.behindBy;
  const [step, setStep] = useState<Step>({ kind: 'checking' });
  const [report, setReport] = useState(false);
  const [offer, setOffer] = useState<OfferTarget | null>(null);
  // WHY remembered: a try that finds the reply still running puts the popup back exactly as it was asked (same facts, same picker)
  const lastAsk = useRef<Step>({ kind: 'ask', facts: null });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A chat that was watched when this popup opened and no longer is runs on THIS computer now (a chat closed or deleted takes its tab, and this popup, with it).
  // WHY the store is asked, not the prop: a press or a waiting move made a moment before the redraw must see it too.
  const wasWatched = useRef(!!watch && !!getWatchState(sessionId));
  const arrived = useCallback(() => wasWatched.current && !getWatchState(sessionId), [sessionId]);
  const here = wasWatched.current && !watch;
  const fromRow = watch ? devices.find((d) => d.id === watch.hostDevice) : devices.find((d) => d.isThis);
  const fromName = fromHere ? 'this device' : (fromRow?.name ?? 'the other device');
  // Taking a chat from a device that is off says what that costs. "Is offline" only when this device's own network is known to be up.
  const reach = useReach();
  const fromOff = toHere && watch?.state === 'host-offline';
  // A chat the window names by the version it watches, or (a chat that runs here) by the app's own session id.
  const req = useCallback((to: string) => (watch ? { version: watch.version, to } : { sessionId, to }), [watch, sessionId]);

  // The facts the engine can give (asked once when the popup opens). A refusal to answer is not an error: the popup then says only what the window itself knows.
  useEffect(() => {
    let live = true;
    const b = bridge();
    if (!b) { setStep({ kind: 'ask', facts: null }); return undefined; }
    // (an answer that comes after the press changes nothing)
    const answer = (facts: MeshMoveFacts | null): void => { if (live) setStep((cur) => (cur.kind === 'checking' || cur.kind === 'ask' ? { kind: 'ask', facts } : cur)); };
    void b.moveFacts(req(target.id)).then((r) => answer(r.ok ? r.facts : null), () => answer(null));
    return () => { live = false; };
  }, [req, target.id]);
  // WHY: with the other device off, "Continue here" must work (DECISIONS), so the facts are waited for only briefly
  useEffect(() => {
    if (!fromOff) return undefined;
    const t = setTimeout(() => setStep((cur) => (cur.kind === 'checking' ? { kind: 'ask', facts: null } : cur)), FACTS_WAIT_MS);
    return () => clearTimeout(t);
  }, [fromOff]);

  if (step.kind === 'ask') lastAsk.current = step;
  const situation: MoveSituation = {
    fromHere, from: fromName, to: toHere ? 'this device' : target.name,
    // WHY nothing is said about a device that is off: what it was doing is not known, and the chat can only be taken from its last finished reply
    ...(fromHere || (watch && watch.state !== 'host-offline') ? running : { replyRunning: false, commandsRunning: 0, helpersRunning: 0 }),
  };
  // WHY the running device's own answer counts too: for a chat that runs elsewhere it is the authority (the window's mirror of the chat may lag a moment)
  if (step.kind === 'ask' && step.facts?.replyRunning) situation.replyRunning = true;

  const stopWaiting = useRef(stopFlag());
  // Cancel is usable while a move is on its way, and greys once there is nothing left to cancel. WHY the popup still closes then: asking the other computer to start can go on for minutes
  const [tooLate, setTooLate] = useState(true);
  const deps = useCallback((model?: string): FollowMoveDeps => ({
    // WHY asked again by itself: devices still comparing the chat, a busy device, or one the hand-over has not reached yet, are a wait
    moveChat: async () => {
      setTooLate(false);
      const r = await continueWhenArrived((press) => bridge()!.moveChat({ press, ...req(target.id), ...(model ? { model } : {}), ...(picked.current ? { binding: picked.current } : {}), ...(without.current ? { talk: true } : {}) }), {
        flag: stopWaiting.current, cancel: (press, look) => bridge()?.cancelMove?.({ ...req(target.id), press, look }), handedOver: () => { if (alive.current) setTooLate(true); }, waiting: () => { if (alive.current) setStep({ kind: 'arriving' }); }, notYet: (m) => !m.ok && (NOT_YET.includes(m.failure.reason) || m.failure.reason === 'chat-arriving'),
      });
      if (alive.current) setTooLate(true);
      return r === 'stopped' ? { ok: false as const, failure: { reason: 'cancelled' as const } } : r;
    },
    openChat: (chatId) => bridge()!.openChat(chatId, true),
    // A chat that ran here ends here, cleanly, before the window shows the other device's copy; a chat watched from a third device just closes its watch (ipc/session.ts).
    carryDraft: (to) => shareDraft(sessionId, to),
    destroyOld: () => { void window.claude.session.destroy(sessionId, { only: watch ? 'view' : 'running' }); },
    oldSessionId: sessionId,
    shown: () => alive.current,
    onMoveFailed: (failure) => {
      if (failure.reason === 'cancelled') return;
      if (alive.current) setStep({ kind: 'failed', failure, again: 'move' });
      else if (failure.reason === 'cannot-start') reportFailure({ what: `start this chat on ${target.name}`, cause: failure.detail, where: 'MoveChat.followMove', show: 'toast' });
      else { const w = failureWords(failure); reportFailure({ what: 'move the chat (it stays where it was)', cause: 'message' in w ? w.message : undefined, where: 'MoveChat.followMove', show: 'toast' }); }
    },
    onOpenFailed: (chatId, shownStill) => {
      if (shownStill) setStep({ kind: 'failed', failure: { reason: 'error' }, again: 'open', chatId });
      // the popup went with the old chat view: say so in the app's own notice instead of leaving a blank window
      else reportFailure({ what: 'show the chat on the other device (it was moved; open it from the Resume list)', cause: 'the chat did not open in time', where: 'MoveChat.followMove', show: 'toast' });
    },
    onDone: onClose,
  }), [req, target.id, sessionId, onClose, watch]);

  // the assistant model picked from the other device's list, for a move away
  const picked = useRef<ModelBinding | undefined>(undefined);
  // the person chose to send the chat without its project's files
  const without = useRef(false);

  // WHY these two end in 'retry' for a reply or message still going: the running device said "not yet", which is not a failure but a wait (pending-move.ts)
  const continueHere = useCallback(async (binding?: ModelBinding, model?: string): Promise<'retry' | 'finished'> => {
    const b = bridge();
    if (!b) return 'finished';
    // the chat is already here: what was asked for has happened
    if (!watch || arrived()) { onClose(); return 'finished'; }
    setStep({ kind: 'busy' });
    stopWaiting.current.stopped = false;
    // WHY a thrown call is the engine's plain 'error': no cause is known, so none is named (docs/error-message-standards.md).
    setTooLate(false);
    const ack = await continueWhenArrived<MeshContinueResult>(async (press) => { try { return await continueHereAsking({ press, version: watch.version, ...(binding ? { binding } : {}), ...(model ? { model } : {}) }); } catch { return { ok: false, failure: { reason: 'error' } }; } }, {
      flag: stopWaiting.current, cancel: (press, look) => bridge()?.cancelMove?.({ version: watch.version, press, look }), handedOver: () => { if (alive.current) setTooLate(true); }, waiting: () => { if (alive.current) setStep({ kind: 'arriving' }); },
    });
    if (alive.current) setTooLate(true);
    if (ack === 'stopped') return 'finished';
    if (!ack.ok && ack.failure.reason === 'cancelled') { if (alive.current) setStep(lastAsk.current); return 'finished'; }
    // WHY silent: whatever the answer says, the chat is here and running; an error over it would be false
    if (!ack.ok && arrived()) return 'finished';
    if (!ack.ok) {
      if (isWait(ack.failure)) { if (alive.current) setStep(lastAsk.current); return 'retry'; }
      // WHY the offer instead of the dead end (owner deck mesh-sync-talk-only-offer): a chat whose project is not on this device can still continue here; the popup is replaced by the offer, and Cancel leaves everything as it was
      if (ack.failure.reason === 'project-missing' && alive.current) { setStep(lastAsk.current); setOffer({ version: watch.version }); return 'finished'; }
      if (alive.current) setStep({ kind: 'failed', failure: ack.failure, again: 'move' });
      // WHY `chat-arriving` apart: the chat is already this device's by then, so "it stays where it was" would be false
      else { const w = failureWords(ack.failure); reportFailure({ what: ack.failure.reason === 'chat-arriving' ? 'bring the chat here' : 'bring the chat here (it stays where it was)', cause: 'message' in w ? w.message : undefined, where: 'MoveChat.continueHere', show: 'toast' }); }
      return 'finished';
    }
    clearNotSent(sessionId);
    // the engine started it here itself (nothing said yet, or without its files): nothing is left for this window to start
    if (ack.started) { if (alive.current) onClose(); return 'finished'; }
    if (!ack.resume) { if (alive.current) setStep({ kind: 'failed', failure: { reason: 'error' }, again: 'move' }); return 'finished'; }
    const switched = await resumeHere(ack.sessionId, ack.resume, sessionId);
    // A resume that did not start has already raised the app's own "Couldn't resume" notice with Try again; the popup closes and the chat stays as the person's only view.
    const { sessionId: chatSession, resume } = ack;
    if (switched) confirmStarted({ version: watch.version }, chatSession, () => resumeHere(chatSession, resume));
    if (alive.current) onClose();
    return 'finished';
  }, [watch, sessionId, onClose, arrived]);

  const moveAway = useCallback(async (model?: string): Promise<'retry' | 'finished'> => {
    if (!bridge()) return 'finished';
    // a move asked of the computer the chat was watched on has nothing to ask once the chat is here
    if (arrived()) return 'finished';
    setStep({ kind: 'busy' });
    stopWaiting.current.stopped = false;
    let wait = false;
    const d = deps(model);
    await followMove({ ...d, cancelled: newFollow(sessionId), onMoveFailed: (f) => { if (isWait(f)) wait = true; else d.onMoveFailed(f); } });
    if (wait && alive.current) setStep(lastAsk.current);
    return wait ? 'retry' : 'finished';
  }, [deps, arrived]);

  // The one try both directions make; `model` is only for a move to another device whose model had to be picked.
  const attempt = useCallback((model?: string, binding?: ModelBinding): PendingAttempt => () => (toHere ? continueHere(binding, model) : moveAway(model)), [toHere, continueHere, moveAway]);
  const pending = usePending(sessionId);
  // WHY known from two places: the window's own chat state (live) and the running device's answer to the popup's question; either one means a reply is going
  const waitingNow = !!situation.replyRunning;
  const [model, setModel] = useState<string | null>(null);
  const [binding, setBinding] = useState<ModelBinding | null>(null);
  const [chosen, setChosen] = useState(false);
  const confirm = (): void => {
    picked.current = toHere ? undefined : binding ?? undefined;
    // WHY asked again with a Claude model picked for a move away: the other device answers about the model first, so what else it lacks (the project) is learned only now
    if (!toHere && pickModel && model && !chosen && !without.current) {
      setStep({ kind: 'busy' });
      stopWaiting.current.stopped = false; setTooLate(false);
      void bridge()!.moveFacts({ ...req(target.id), model }).catch(() => null /* benign: the move itself says what it finds */).then((r) => {
        setTooLate(true);
        if (stopWaiting.current.stopped) return;
        setChosen(true);
        if (r?.ok && (r.facts.targetRefuses === 'project-missing' || (!r.facts.targetRefuses && r.facts.projectNotShared))) { setStep({ kind: 'ask', facts: r.facts }); return; }
        if (lastAsk.current.kind === 'ask') setStep(lastAsk.current);
        go();
      });
      return;
    }
    go();
  };
  // Cancel on the wait reaches a try already out, and drops a model picked for it
  const giveUp = (): void => { stopWaiting.current.stopped = true; cancelFollow(sessionId); if (watch) keepModelPick(watch.version, null); };
  const go = (): void => {
    const attempted = attempt(model ?? undefined, binding ?? undefined);
    // WHY a refusal at the very moment of the move also becomes a wait: a reply can start between the popup and the tap
    if (waitingNow) { startPending(sessionId, attempted, undefined, giveUp, 0); return; }
    void attempted().then((r) => { if (r === 'retry') startPending(sessionId, attempted, undefined, giveUp); });
  };
  const retry = (): void => {
    if (step.kind !== 'failed') return;
    // WHY an open that failed is retried alone: the other device already took the chat over, so asking it to move again would be wrong.
    if (step.again === 'open' && step.chatId) { setStep({ kind: 'busy' }); void followMove({ ...deps(), cancelled: newFollow(sessionId) }, { chatId: step.chatId }); return; }
    confirm();
  };

  const title = fromOff && reach === 'known' ? `${fromName} is offline` : toHere ? M.here : M.to(target.name);
  const asked = step.kind === 'ask' && step.facts?.targetRefuses && !NOT_YET.includes(step.facts.targetRefuses) ? step.facts.targetRefuses : null;
  // WHY a sign-in stop here only for a chat coming to THIS device (DECISIONS §4: missing sign-in is a stop-and-ask case): the person is offered signing in instead of a takeover that would stall
  const signInHere = toHere && (asked === 'signed-out' || asked === 'claude-missing');
  // WHY the sign-in case is taken out of `refuses`: it has its own words and its own buttons below, so the plain refusal branches never see it
  // a model picked from the other device's list answers its refusal: the popup is then the ordinary move
  // the missing project has its own window, never a plain refusal
  const refuses = signInHere || (chosen && !toHere) || asked === 'project-missing' ? null : asked;
  // WHY only a Claude Code chat: its models are the same four names on every device, so a pick made here means the same there. An assistant chat's models belong to providers set up on one device (their ids differ per device), so a pick made here could not be honoured there.
  const pickModel = refuses === 'model-missing' && step.kind === 'ask' && !!step.facts && byKind(step.facts.runtime, { 'claude-code': true, native: false, antigravity: false });
  const lines = step.kind === 'ask' ? moveLines(situation) : [];
  const main = toHere ? M.here : M.to(target.name);
  // WHY the popup goes by itself: the chat is here, or already on the picked computer, so there is nothing left to ask. A move of its own under way is left to finish and say what happened.
  const overtaken = here ? toHere || (step.kind !== 'busy' && step.kind !== 'arriving') : !!watch && watch.hostDevice === target.id && (step.kind === 'checking' || step.kind === 'ask');
  useEffect(() => {
    if (!overtaken) return;
    cancelPending(sessionId);
    onClose();
  }, [overtaken]); // eslint-disable-line react-hooks/exhaustive-deps -- once; onClose is new on every render
  // Antigravity missing or signed out HERE: its notice and button replace this popup
  const agyHere = toHere && (asked === 'agy-signed-out' || asked === 'agy-missing') ? asked : null;
  useEffect(() => {
    if (!agyHere) return;
    reportContinueFailure({ reason: agyHere }, 'MoveChat.antigravity');
    onClose();
  }, [agyHere]); // eslint-disable-line react-hooks/exhaustive-deps -- once per answer; onClose is new on every render
  if (agyHere || overtaken) return null;
  // the project window, the same one in both directions: the project is missing on the device the chat goes to, or is not synced with it
  const needsProject = step.kind === 'ask' && !!step.facts && !without.current && (asked === 'project-missing' || ((!asked || (asked === 'model-missing' && chosen)) && step.facts.projectNotShared));
  // WHY before every question below: a popup opened again must show the wait, not ask the same thing a second time.
  // Not over the two "Continue here" project windows: they draw the same sign themselves, and close this popup when the chat arrives.
  if (pending && step.kind !== 'busy' && !offer && !(needsProject && toHere && watch)) return <MoveWaits chatKey={sessionId} title={toHere ? M.here : M.to(target.name)} onOk={onClose} />;
  // The offer replaces this popup while it is up; every way out of it (Cancel, done, a refusal) also closes this popup.
  if (offer) {
    return <TalkOnlyOfferFlow target={offer} onClose={onClose} sessionId={sessionId}
      onStarted={() => { clearNotSent(sessionId); void window.claude.session.destroy(sessionId, { only: 'view' }); }}
      onFailed={(failure) => reportContinueFailure(failure, 'MoveChat.talkOnlyOffer')} />;
  }
  // WHY the app's own chooser, before anything moves: this device lacks the built-in chat's model; Cancel leaves the chat where it runs
  if (toHere && refuses === 'model-missing' && step.kind === 'ask' && !!step.facts && byKind(step.facts.runtime, { 'claude-code': false, native: true, antigravity: false })) {
    return <ResumeModelDialog binding={binding} onBinding={setBinding} onCancel={onClose} onResume={async () => { confirm(); }}
      onManageModels={() => { onClose(); window.dispatchEvent(new CustomEvent('youcoded:open-model-providers')); }} />;
  }
  // the same chooser with the OTHER device's models, before anything moves there
  const theirs = !toHere && refuses === 'model-missing' && step.kind === 'ask' ? step.facts?.targetModels : undefined;
  if (theirs && !chosen) {
    return <ResumeModelDialog binding={binding} onBinding={setBinding} hostLists={theirs} onCancel={onClose} onResume={async (pick) => {
      // asked again with the pick: what else the other device lacks (the project) is learned before anything is copied or moved
      const r = await bridge()!.moveFacts({ ...req(target.id), binding: pick }).catch(() => null /* benign: the move itself says what it finds */);
      if (r?.ok) setStep({ kind: 'ask', facts: r.facts });
      setChosen(true);
    }} />;
  }
  if (needsProject && toHere && watch) return <TalkOnlyOfferFlow target={{ version: watch.version }} onClose={onClose} sessionId={sessionId} hostName={fromName}
    onStarted={() => { clearNotSent(sessionId); void window.claude.session.destroy(sessionId, { only: 'view' }); }} onFailed={(failure) => reportContinueFailure(failure, 'MoveChat.talkOnlyOffer')} />;
  if (needsProject && !toHere && step.kind === 'ask' && step.facts) {
    const chat = step.facts.chatId;
    return <SendAwayOffer chatId={chat} to={target.id} name={target.name} from={fromHere ? `this ${deviceNoun()}` : fromName} selfName={devices.find((d) => d.isThis)?.name} onClose={onClose}
      onWithoutFiles={() => { without.current = true; setChosen(true); confirm(); }}
      onCopying={({ name }) => { picked.current = binding ?? undefined; const move = attempt(model ?? undefined); onClose(); void followCopyThere({ chat, to: target.id, name, sessionId }).then((done) => { if (done) void moveWhenCopied(chat, sessionId, move, giveUp); }); }} />;
  }
  if (signInHere) return <SignInHere onClose={onClose} missing={asked === 'claude-missing'} />;
  // our server's room is nothing the person can act on: only turning the other device on helps, so that is all the popup says
  if (toHere && step.kind === 'failed' && step.failure.reason === 'server-full') {
    return (
      <Dialog open onClose={onClose} size="panel" title={title} screen="chat/mesh-move-confirm">
        <OneJobCard actions={<Button variant="primary" onClick={onClose}>{M.ok}</Button>}>
          <OneJobText><p>{watchWords.storedOffline(fromName)}</p></OneJobText>
        </OneJobCard>
      </Dialog>
    );
  }
  return (
    <Dialog open onClose={() => { stopWaiting.current.stopped = true; onClose(); }} size="panel" title={refuses && !pickModel ? M.cannot(target.name) : title} screen="chat/mesh-move-confirm">
      <OneJobCard actions={refuses && !pickModel ? (
        <Button variant="primary" onClick={onClose}>{M.ok}</Button>
      ) : (<>
        {/* WHY no main button while the error shows: its own Try again does the same thing, and two buttons for one action read as two choices. */}
        {step.kind !== 'failed' && <Button variant="primary" onClick={confirm} disabled={step.kind === 'checking' || step.kind === 'busy' || step.kind === 'arriving' || (pickModel && !model)}>{step.kind === 'busy' || step.kind === 'arriving' ? (toHere ? M.workingHere : M.working(target.name)) : main}</Button>}
        <Button variant="secondary" onClick={() => { stopWaiting.current.stopped = true; onClose(); }} disabled={step.kind === 'busy' && tooLate}>{M.cancel}</Button>
      </>)}>
        {step.kind === 'failed' ? (
          <>
            <FailureNotice failure={step.failure} deviceName={toHere ? undefined : target.name} onRetry={retry} onReport={() => setReport(true)} />
            <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Move chat to another device', ...(step.failure.reason === 'cannot-start' && typeof step.failure.detail === 'string' ? { error: step.failure.detail } : {}) }} />
          </>
        ) : pickModel ? (
          <OneJobText>
            <FailureLine failure={{ reason: 'model-missing' }} />
            {/* The app's own model picker, the one the Resume list uses, limited to Claude Code models. */}
            <ModelPicker value={model ? { runtime: 'claude', alias: model } : null} includeNative={false}
              onSelect={(c) => { if (c.runtime === 'claude') setModel(c.alias); }} />
          </OneJobText>
        ) : refuses ? (
          <OneJobText><FailureLine failure={{ reason: refuses }} deviceName={toHere ? undefined : target.name} /></OneJobText>
        ) : step.kind === 'arriving' ? (
          <StatusStrip tone="busy">{stuckWords.downloading}</StatusStrip>
        ) : fromOff ? (
          // WHY before the check: with the device off there is nothing to wait for before saying what continuing does
          <OneJobText>
            {/* (in the body, not the title: a title is cut short at a phone's width) */}
            {behindBy && reach === 'known' ? <p data-move-behind={behindBy}>{watchWords.behindOffline(fromName, behindBy)}.</p> : null}
            <p>{watchWords.continueOffline(fromName)}</p>
          </OneJobText>
        ) : step.kind === 'checking' ? (
          <OneJobText><p>{M.checking}</p></OneJobText>
        ) : (
          <OneJobText>
            {lines.length === 0 ? <p data-move-goes-to={toHere ? 'here' : target.id}>{M.none(toHere ? 'this device' : target.name)}</p>
              : <ul className="space-y-1.5" data-move-lines="">{lines.map((l) => <li key={l}>{l}</li>)}</ul>}
          </OneJobText>
        )}
      </OneJobCard>
    </Dialog>
  );
}

/** The stop-and-ask for a chat that would come to a device with no working Claude sign-in (DECISIONS §4): offers signing in instead of a takeover that would stall.
 *  `missing`: Claude Code is not there at all, so the offer is to install it, in the Cloud providers card's own words. */
export function SignInHere({ onClose, missing = false }: { onClose: () => void; missing?: boolean }) {
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const install = async () => {
    setInstalling(true); setError(null);
    try {
      const r = await (window as any).claude?.claudeCode?.install?.();
      if (r && r.success === false) { setError(r.error ?? 'Claude Code could not be installed.'); setInstalling(false); return; }
      onClose();
    } catch (e) { setError(e instanceof Error ? e.message : 'Claude Code could not be installed.'); setInstalling(false); }
  };
  return (
    <Dialog open onClose={onClose} size="panel" title={M.here} screen="chat/mesh-move-confirm">
      <OneJobCard actions={<>
        {missing
          ? <Button variant="primary" onClick={() => void install()} disabled={installing}>{installing ? 'Installing…' : 'Install Claude Code'}</Button>
          // WHY the app's own sign-in (the one the expired-sign-in card uses), then this popup closes so the sign-in screen is what shows
          : <Button variant="primary" onClick={() => { void startSignIn('claude'); onClose(); }}>{M.signIn}</Button>}
        <Button variant="secondary" onClick={onClose}>{M.cancel}</Button>
      </>}>
        <OneJobText>
          <p>{missing ? 'Claude Code is not installed' : stuckWords.signedOut(deviceNoun())}</p>
          {error && <FieldError as="p" size="2xs">{error}</FieldError>}
        </OneJobText>
      </OneJobCard>
    </Dialog>
  );
}

const FACTS_WAIT_MS = 2000;

/** Answers that are asked again by themselves while the popup is open. */
const NOT_YET: readonly string[] = ['chat-checking', 'target-busy'];

/** A named refusal as one plain sentence (no invented cause: the words come from `failureWords`). */
function FailureLine({ failure, deviceName }: { failure: MeshFailure; deviceName?: string }) {
  // only the sign-in sentence names the device here: the others are true of either end
  const w = failureWords(failure, failure.reason === 'signed-out' ? deviceName : undefined);
  return <FieldError as="p" size="2xs">{'message' in w ? w.message : 'This step did not finish.'}</FieldError>;
}
