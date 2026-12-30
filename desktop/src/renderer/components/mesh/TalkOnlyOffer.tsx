// TalkOnlyOffer.tsx — the popup that replaces the dead end when a chat's project is not on this device (owner decks mesh-sync-talk-only-offer 2026-12-10, and mesh-sync-project-copy).
//
// It opens when "Continue here", "Move to this device" or a Resume meets the engine's `project-missing` answer. Two buttons:
//   * "Continue without project files" (main): continue the chat here WITHOUT the project (continueHere with talkOnly). Cancel leaves the chat exactly where it was.
//   * "Enable sync for this project" (second, quieter): turns on sync for the project and copies it here. When copying is impossible the button is GREYED and the reason is only a hover hint (the app's Tooltip,
//     which is press-and-hold on a phone), never text in the popup (owner, P-3). Pressing it shows ONE confirmation card (Q-4 "one card"); "Enable sync and download" then closes the popup and the copy runs in the background with its strip in the chat's tab (ProjectCopyStrip). The chat moves to this device only when the copy is done and the engine's takeover gate
//     passes; while the other device is mid-reply the strip says the switch waits, and it moves by itself when the reply ends (project-copy-takeover.ts). Only the Resume list (no tab) still takes the chat over first.
//
// Parts: `TalkOnlyOffer` / `CopyConfirmCard` only draw (the screens photograph them with made-up facts); `TalkOnlyOfferFlow` owns the calls and tells its caller how it ended.
import { canKeepProjectFiles } from '../../can-keep-project-files';
import { carryPick, continueHereAsking, keepModelPick } from './model-ask';
import { StatusStrip } from '../ui/StatusStrip';
import { continueWhenArrived, stopFlag } from './continue-wait';
import { SameProjectCard } from './SameProjectCard';
import { sameProjectWords, stuckWords } from './mesh-words';
import { showWhereItRuns } from './start-failed';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, CARD_LEVEL_2, Dialog, ErrorState, OneJobCard, OneJobText, ProgressBar, Tooltip } from '../ui';
import { memoWhileClosed } from '../memo-while-closed';
import type { MeshContinueResult, MeshFailure, MeshFetchFacts, MeshFetchFailure } from '../../../shared/mesh-devices-types';
import { copyWords as CW, copySize, talkOfferWords as W, watchWords } from './mesh-words';
import { reachNow } from './reach';
import { copyFailure } from './project-copy-failure';
import { copyFacts, earlyRefusal, startCopy, showChatHere } from './project-copy-actions';
import { bindCopySession, dismissCopy, getCopy, setSwitching, whenCopyEnds } from '../../state/project-copy';
import { takeOverWhenCopied } from './project-copy-takeover';
import { SignInHere } from './MoveChat';
import { listTabs } from './session-chat';
import { isWait, startPending, usePending, type PendingAttempt } from './pending-move';
import { MoveWaits } from './MoveWaits';
import { getWatchState } from '../../state/watch-state';
import { moveWords as M } from './mesh-words';

/** Told to the watched tab when the chat could not move here after its project copied because this device has no Claude sign-in. WHY an event: the offer's own popup is gone by then; the tab is what stays. */
export const SIGN_IN_STOP_EVENT = 'youcoded:mesh-sign-in-stop';
/** The two reasons that stop and ask (sign in, or install Claude Code) instead of being told as a failure. */
const needsClaude = (r: MeshFailure['reason']): r is 'signed-out' | 'claude-missing' => r === 'signed-out' || r === 'claude-missing';

export const TalkOnlyOffer = memoWhileClosed(function TalkOnlyOffer({ open, busy, waiting = false, canCancel = false, onContinue, onCancel, secondary, noTalk = false, where, present = false }: {
  /** the other device's name when the chat is being sent there */ where?: string;
  /** a folder is already there (just not synced): the sentence saying it is missing would be untrue */ present?: boolean;
  /** an Antigravity chat cannot run without the files, so only the copy is offered */
  noTalk?: boolean; open: boolean; busy: boolean; /** the chat's messages are still arriving: the person may still leave */ waiting?: boolean; /** the chat is on its way and not handed over yet: Cancel undoes it */ canCancel?: boolean; onContinue: () => void; onCancel: () => void; secondary?: ReactNode;
}) {
  return (
    <Dialog open={open} onClose={onCancel} busy={busy && !waiting && !canCancel} size="panel" title={W.title(where)} screen="chat/talk-offer">
      <OneJobCard actions={(<>
        {!noTalk && <Button variant="primary" onClick={onContinue} disabled={busy}>{W.main}</Button>}
        {secondary}
        <Button variant="secondary" onClick={onCancel} disabled={busy && !waiting && !canCancel}>{W.cancel}</Button>
      </>)}>
        {!present && <OneJobText><p>{W.lead(where)}</p></OneJobText>}
        {waiting && <StatusStrip tone="busy">{stuckWords.downloading}</StatusStrip>}
      </OneJobCard>
    </Dialog>
  );
});

/** The second button. Enabled, or greyed with the reason as a hover hint (the whole reason lives in the hint, owner P-3). */
export function CopyOfferButton({ onPress, hint, disabled }: { onPress: () => void; hint?: string; disabled?: boolean }) {
  const btn = <Button variant="secondary" disabled={disabled} onClick={onPress}>{CW.second}</Button>;
  // WHY under the whole button group (owner, project-copy-3 B): above or below the greyed button the hint sat on the main button's words or on Cancel; against the group it hangs below Cancel and covers no label
  return hint && disabled ? <Tooltip text={hint} placement="bottom" anchorToParent tapOpens>{btn}</Tooltip> : btn;
}

/** The storage block: what the copy needs against what is free (the engine's numbers), with the app's own bar. */
function Space({ need, free, where }: { need: number; free: number; where?: string }) {
  return (
    <div className={`${CARD_LEVEL_2} rounded-lg p-3 space-y-2`} data-copy-space="">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="text-fg font-medium">{CW.needed(copySize(need))}</span>
        <span className="text-fg-muted text-right">{CW.free(copySize(free), where)}</span>
      </div>
      <ProgressBar percent={free > 0 ? (need / free) * 100 : 100} outlined aria-label={`${CW.needed(copySize(need))}. ${CW.free(copySize(free), where)}`} />
    </div>
  );
}

/** The confirmation (Q-4 "one card"): where the project is, why it has to be copied, what stays behind, that it stays in sync, the room it needs, two stacked buttons. Only facts the engine reports. */
export function CopyConfirmCard({ facts, busy, waiting, canCancel = false, error, onGo, onCancel, onRetry, where, holders, sizing = false, offHint }: { /** the sizes are not known yet: no size box, and nothing to press */ sizing?: boolean; /** why it cannot be pressed: the other device is off */ offHint?: string; /** the other device's name when the chat is being sent there */ where?: string; /** who has the files, when the caller knows better than the facts */ holders?: string[]; canCancel?: boolean; facts: MeshFetchFacts; busy: boolean; waiting: boolean; error?: MeshFetchFailure; onGo: () => void; onCancel: () => void; onRetry: () => void }) {
  // the size block above already says how much is free, once
  const f = error ? copyFailure(error.reason === 'not-enough-space' ? { ...error, freeBytes: undefined } : error, facts.holderName) : null;
  return (
    <OneJobCard actions={(<>
      {(() => {
        const go = <Button variant="primary" onClick={onGo} disabled={busy || sizing || !!offHint || (!facts.enough && !facts.approx)}>{CW.go}</Button>;
        return offHint ? <Tooltip text={offHint} placement="bottom" anchorToParent tapOpens>{go}</Tooltip> : go;
      })()}
      <Button variant="secondary" onClick={onCancel} disabled={busy && !waiting && !canCancel}>{CW.cancel}</Button>
    </>)}>
      <OneJobText>
        <p>{CW.missing(facts.name, holders ?? (facts.holderNames?.length ? facts.holderNames : [facts.holderName ?? CW.anotherDevice]), where)}</p>
        <p>{CW.after}</p>
      </OneJobText>
      {!sizing && <Space need={facts.needBytes} free={facts.freeBytes} where={where} />}
      {waiting && <StatusStrip tone="busy">{stuckWords.downloading}</StatusStrip>}
      {/* WHY Try again on every notice here: the app's red notice always carries an action, and trying again (asking the engine once more) is the true one for a refusal this early */}
      {/* WHY not when the sizes are an estimate (U4): the engine does not refuse on an estimate, so neither does the card; the real size decides while copying */}
      {!facts.enough && !facts.approx && <ErrorState message={CW.noSpace()} onRetry={onRetry} />}
      {f && (f.message ? <ErrorState message={f.message} onRetry={onRetry} /> : <ErrorState title={f.title} explainer={f.explainer} onRetry={onRetry} />)}
    </OneJobCard>
  );
}

/** What the caller names to continue: the chat (Resume list) or the version a watch strip shows. */
export type OfferTarget = { chatId: string; version?: undefined } | { version: string; chatId?: undefined };

type Facts = { kind: 'loading' } | { kind: 'ok'; facts: MeshFetchFacts } | { kind: 'no'; failure: MeshFetchFailure };

/** The reason the second button is greyed, as the hover hint. */
export function hintFor(f: MeshFetchFailure, hostName: string | null): string {
  if (f.reason === 'holder-offline') { const r = reachNow(); if (r !== 'known') return r === 'offline' ? watchWords.offlineHere : CW.unavailableHint; const n = f.holderName ?? hostName; return n ? CW.offHint(n) : CW.offHintUnnamed; }
  if (f.reason === 'destination-exists') return CW.alreadyThere;
  return CW.unavailableHint;
}

/**
 * The offer with its calls. `target` null = closed. On success `onStarted` hears the engine's answer (the chat is running here already, so no resume is needed); a refusal (any reason) closes the popup and goes to
 * `onFailed`, which shows it the way the caller shows every other failure. Cancel does nothing at all. `hostName` = the device that runs the chat (for the hint when the other device is off).
 */
export function TalkOnlyOfferFlow({ target, onClose, onStarted, onFailed, hostName = null, startAtConfirm = false, sessionId = null }: {
  /** `startAtConfirm`: open straight on the confirmation card (only the photo-only screens use it; a person always reaches the card through the second button) */
  target: OfferTarget | null; onClose: () => void; startAtConfirm?: boolean;
  /** The tab that shows the chat another device runs: the copy's strip is drawn there, and the chat moves here once the copy is done (project-copy-takeover.ts). */
  sessionId?: string | null;
  onStarted: (r: Extract<MeshContinueResult, { ok: true }>) => void; onFailed: (f: MeshFailure) => void; hostName?: string | null;
}) {
  const [busy, setBusy] = useState(false);
  // WHY a sign-in stop of its own (two-computer run 3): this device has no working Claude sign-in, so the takeover is refused at the engine's one door. Saying "that device is not signed in" would name the wrong device; this is the same stop the other Continue here routes show.
  const [signInStop, setSignInStop] = useState<false | 'signed-out' | 'claude-missing'>(false);
  const [facts, setFacts] = useState<Facts>({ kind: 'loading' });
  const [step, setStep] = useState<'offer' | 'confirm'>('offer');
  const [error, setError] = useState<MeshFetchFailure | undefined>();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // WHY facts are asked when the popup opens (not when the second button is pressed): whether copying is possible decides if the button is greyed, and the hover hint must be ready
  useEffect(() => {
    setStep('offer'); setError(undefined);
    if (!target) { setFacts({ kind: 'loading' }); return undefined; }
    let live = true;
    setFacts({ kind: 'loading' });
    void copyFacts(target).then((r) => { if (!live) return; setFacts(r.ok ? { kind: 'ok', facts: r.facts } : { kind: 'no', failure: r.failure }); if (r.ok && startAtConfirm) setStep('confirm'); });
    return () => { live = false; };
  }, [target, startAtConfirm]);

  // The greyed button wakes by itself when the other device comes back (U5): while the popup is open on the first step and the answer was "no", ask again every few seconds (a chain of single waits, stopped when closed)
  useEffect(() => {
    if (!target || step !== 'offer' || facts.kind !== 'no' || facts.failure.reason !== 'holder-offline') return undefined;
    let live = true; let timer: ReturnType<typeof setTimeout>;
    const again = (): void => {
      timer = setTimeout(() => { void copyFacts(target).then((r) => { if (!live) return; if (r.ok) setFacts({ kind: 'ok', facts: r.facts }); else setFacts({ kind: "no", failure: r.failure }); }); }, 4000);
    };
    again();
    return () => { live = false; clearTimeout(timer); };
  }, [target, step, facts]);

  const [waiting, setWaiting] = useState(false);
  // Cancel is usable while the chat is on its way here, and greys only once there is nothing left to cancel
  const [tooLate, setTooLate] = useState(true);
  const stopWaiting = useRef(stopFlag());
  const watchedAtPress = useRef(false);
  const leave = useCallback(() => { stopWaiting.current.stopped = true; setWaiting(false); setBusy(false); const key = target?.chatId ?? target?.version; if (key) keepModelPick(key, null); onClose(); }, [onClose, target]);
  const continueOnce = useCallback(async (press: string): Promise<MeshContinueResult> => {
    const b = window.claude?.mesh;
    // WHY a thrown call is the engine's plain 'error': no cause is known, so none is named (docs/error-message-standards.md).
    try { return b ? await continueHereAsking({ ...target!, press, talkOnly: true }) : { ok: false, failure: { reason: 'error' } }; } catch { return { ok: false, failure: { reason: 'error' } }; }
  }, [target]);
  const continueChat = useCallback(async () => {
    stopWaiting.current.stopped = false;
    setTooLate(false);
    const r = await continueWhenArrived(continueOnce, { flag: stopWaiting.current, cancel: (press, look) => window.claude.mesh?.cancelMove?.({ ...target!, press, look }), handedOver: () => { if (alive.current) setTooLate(true); }, waiting: () => { if (alive.current) setWaiting(true); } });
    if (alive.current) { setWaiting(false); setTooLate(true); }
    return r;
  }, [continueOnce]);
  // One try at "Continue without project files". `retry`: a reply is still being written where the chat runs, so it waits like any other move (pending-move.ts).
  const attempt: PendingAttempt = useCallback(async () => {
    // a waiting try whose chat arrived by another route has nothing left to ask
    if (watchedAtPress.current && !getWatchState(sessionId!)) return 'finished';
    const r = await continueChat();
    if (r === 'stopped') return 'finished';
    if (!r.ok && r.failure.reason === 'cancelled') return 'finished';
    if (!r.ok && sessionId && isWait(r.failure)) return 'retry';
    // WHY the popup is NOT closed for a missing sign-in (two-computer run 5): the Move popup (offline strip) closes by removing this whole component, so closing first lost the sign-in sentence silently. It closes when the sentence is answered.
    // (a popup already closed on a waiting try says it the way other failures are said, which carries the Sign in button)
    if (!r.ok && needsClaude(r.failure.reason) && alive.current) { setSignInStop(r.failure.reason); return 'finished'; }
    // WHY only while mounted: the caller's close would shut a popup opened since
    if (alive.current) onClose();
    if (r.ok) onStarted(r); else onFailed(r.failure);
    return 'finished';
  }, [continueChat, onClose, onStarted, onFailed, sessionId]);
  const go = useCallback(async () => {
    if (!target) return;
    setBusy(true);
    watchedAtPress.current = !!sessionId && !!getWatchState(sessionId);
    const r = await attempt();
    if (alive.current) setBusy(false);
    if (r !== 'retry') return;
    const flag = stopWaiting.current; const key = target.chatId ?? target.version!;
    startPending(sessionId!, attempt, undefined, () => { flag.stopped = true; keepModelPick(key, null); });
  }, [target, attempt, sessionId]);
  const pending = usePending(sessionId ?? '');

  // Enable sync and download: start the copy FIRST (its refusals are known at once and show in the card, with nothing else changed), then open the chat the same way "Continue on this device" does
  const copy = useCallback(async (existing?: 'combine' | 'apart') => {
    if (!target || facts.kind !== 'ok') return;
    setBusy(true); setError(undefined);
    // WHY the chat id comes from the facts (review M1): a popup opened from a watch strip names only a version
    const chat = facts.facts.chat;
    if (target.version) carryPick(target.version, chat);
    const started = await startCopy(chat, facts.facts, existing, true);
    if (!started.ok) { if (alive.current) { setBusy(false); setError(started.failure); } return; }
    // WHY (live run 9): the holder can refuse right after the engine accepted the job (its refusal can even arrive before the answer to "start"); a refusal already known is shown here, in the card, with its approved sentence, and nothing else is changed (no chat is opened)
    const early = earlyRefusal(chat, started.job);
    if (early) { dismissCopy(chat); if (alive.current) { setBusy(false); setError(early); } return; }
    // WHY the copy and the takeover are independent (two-computer run 4): a refused takeover (no Claude sign-in) used to cancel the copy 10 ms after it started. The copy now always runs to its end; the chat moves here
    // only when it is done AND the engine's takeover gate passes, otherwise it stays where it is and the person is told why then.
    if (sessionId) {
      bindCopySession(chat, sessionId);
      if (alive.current) setBusy(false);
      onClose();
      void takeOverWhenCopied({
        chat, copyEnded: () => whenCopyEnds(chat),
        continueHere: () => continueHereAsking({ chatId: chat }),
        resume: (t, id) => new Promise<boolean>((resolve) => window.dispatchEvent(new CustomEvent('youcoded:resume-here', { detail: {
          claudeSessionId: id, projectSlug: t.projectSlug, projectPath: t.projectPath, provider: t.provider, binding: t.binding, replaceSessionId: sessionId, onResult: resolve } }))),
        show: () => showChatHere(chat),
        tabOpen: async () => (await listTabs()).some((s) => s.id === sessionId),
        // WHY: the other device may be mid-reply; the strip says the switch waits, and the chat moves by itself when it ends. Dismissing the strip or closing the tab ends the wait.
        wait: {
          set: (on) => setSwitching(chat, on ? 'waiting-move' : undefined),
          stillWanted: async () => getCopy(chat)?.switching === 'waiting-move' && (await listTabs()).some((s) => s.id === sessionId),
          sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
        },
      }).then((o) => { if (o.kind === 'refused' && o.failure.reason !== 'cancelled') { if (needsClaude(o.failure.reason) && o.failure.back) void showWhereItRuns(o.failure.back); if (needsClaude(o.failure.reason)) window.dispatchEvent(new CustomEvent(SIGN_IN_STOP_EVENT, { detail: { sessionId, why: o.failure.reason } })); else onFailed(o.failure); } });
      return;
    }
    // no tab to show the copy in (the Resume list): the chat is taken over now, as before, but a refusal no longer touches the copy
    const r = await continueChat();
    if (r === 'stopped') return;
    if (alive.current) setBusy(false);
    if (!r.ok && r.failure.reason === 'cancelled') { onClose(); return; }
    if (!r.ok) { if (needsClaude(r.failure.reason) && r.failure.back) void showWhereItRuns(r.failure.back); if (needsClaude(r.failure.reason)) setSignInStop(r.failure.reason); else { onClose(); onFailed(r.failure); } return; }
    onClose(); onStarted(r);
    // D1: the chat must be a tab on screen even when the window had no tab to hang it on; said loudly when it is not
    void showChatHere(chat).then((shown) => { if (!shown) onFailed({ reason: 'error' }); });
  }, [target, facts, continueChat, onClose, onStarted, onFailed, sessionId]);

  // Try again in the card: ask the engine for the facts once more (the room free and whether the other device is on can have changed)
  const reload = useCallback(() => { if (!target) return; setError(undefined); void copyFacts(target).then((r) => { if (alive.current) setFacts(r.ok ? { kind: 'ok', facts: r.facts } : { kind: 'no', failure: r.failure }); }); }, [target]);
  const open = !!target;
  if (pending && sessionId && open) return <MoveWaits chatKey={sessionId} title={M.here} onOk={onClose} />;
  if (signInStop) return <SignInHere missing={signInStop === 'claude-missing'} onClose={() => { setSignInStop(false); onClose(); }} />;
  if (step === 'confirm' && facts.kind === 'ok' && facts.facts.existing) {
    const f = error ? copyFailure(error, facts.facts.holderName) : null;
    // WHY the same question and not the confirmation (P-8): a folder is already there, and only the person knows whether it is the same project
    return (
      <Dialog open={open} onClose={leave} busy={busy && !waiting && tooLate} size="panel" title={sameProjectWords.title} screen="chat/project-copy">
        <SameProjectCard name={facts.facts.name} device={facts.facts.holderName ?? CW.anotherDevice} copying busy={busy} onYes={() => void copy('combine')} onNo={() => void copy('apart')}
          error={f ? (f.message ? { message: f.message, onRetry: reload } : { title: f.title!, explainer: f.explainer!, onRetry: reload }) : undefined} />
        {waiting && <StatusStrip tone="busy">{stuckWords.downloading}</StatusStrip>}
      </Dialog>
    );
  }
  if (step === 'confirm' && facts.kind === 'ok') {
    return (
      <Dialog open={open} onClose={leave} busy={busy && !waiting && tooLate} size="panel" title={CW.confirmTitle} screen="chat/project-copy">
        <CopyConfirmCard facts={facts.facts} busy={busy} waiting={waiting} canCancel={!tooLate} error={error} onGo={() => void copy()} onCancel={leave} onRetry={reload} />
      </Dialog>
    );
  }
  const unavailable = facts.kind === 'no';
  const second = (
    <CopyOfferButton onPress={() => setStep('confirm')} disabled={facts.kind !== 'ok'}
      hint={unavailable ? hintFor(facts.failure, hostName) : undefined} />
  );
  return <TalkOnlyOffer noTalk={!!(target?.chatId ?? (facts.kind === 'ok' ? facts.facts.chat : undefined))?.startsWith('antigravity:')} waiting={waiting} canCancel={!tooLate} open={open} busy={busy} onContinue={() => void go()} onCancel={leave} secondary={canKeepProjectFiles() ? second : undefined} present={facts.kind === 'ok' && !!facts.facts.existing} />;
}
