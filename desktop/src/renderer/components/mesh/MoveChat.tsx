// MoveChat.tsx — picking a device in the chat's device menu (watching deck 2, T-3..T-5, Destin 2026-12-07): "a confirmation popup that explains consequences of moving, if any".
// One popup for both directions: "Continue here" (bring the chat to THIS device) and "Move to <device>" (send it to ANOTHER device that is on). It is the shared one-job card
// (title, short words, buttons stacked with the main one on top, Cancel), the same shell as Switch model and the Resume list's "Phone is offline".
//
// WHAT THE POPUP SAYS comes only from things that are true for THIS chat NOW (mesh-words.ts `moveLines`): the reply running, the commands and helpers running (read from the window's own
// chat state), whether the project's files are shared and whether the other device lacks the model (asked of the engine, which asks the other device). Nothing else is ever listed.
//
// AFTER A MOVE: the other device now owns the chat. This window ends its own copy (a chat that ran here), opens the chat the way any chat on another device is opened (mesh:open-chat),
// and closes the old watched copy (a chat that ran on a third device). A failure is the standard error with Try again, named through `failureWords`.
import { reportFailure } from '../../utils/report-failure';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Dialog, FieldError, OneJobCard, OneJobText } from '../ui';
import { BugReportPopup } from '../development/BugReportPopup';
import { useChatStore } from '../../state/chat-context';
import { backgroundCommandList } from '../../state/background-commands';
import { useSpecialistSummary } from '../../hooks/useSpecialists';
import { clearNotSent } from '../../state/watch-not-sent';
import type { WatchState } from '../../state/watch-state';
import { claudeAliasForModelId } from '../../../shared/model-ids';
import type { MeshContinueResult, MeshDeviceRow, MeshFailure, MeshMoveFacts, MeshResumeTarget } from '../../../shared/mesh-devices-types';
import { FailureNotice } from './DevicesViews';
import { failureWords, moveLines, moveWords as M, type MoveSituation } from './mesh-words';

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/**
 * Resume a chat that is this device's now, through the app's own resume (App.tsx handleResumeSession, the call the Resume list makes), under the id the engine gave,
 * with the chat's own last model. `replace` is the watched copy; App closes it once the local chat is up. Resolves to whether the local chat started.
 */
export function resumeHere(claudeSessionId: string, t: MeshResumeTarget, replace: string): Promise<boolean> {
  return new Promise((resolve) => {
    window.dispatchEvent(new CustomEvent('youcoded:resume-here', { detail: {
      claudeSessionId, projectSlug: t.projectSlug, projectPath: t.projectPath, provider: t.provider,
      model: t.provider === 'claude' && t.model ? (claudeAliasForModelId(t.model) ?? undefined) : undefined,
      replaceSessionId: replace, onResult: resolve,
    } }));
  });
}

/** What the window itself knows about the chat, LIVE: a reply being written, commands and helpers still running. The popup follows it, so a reply that finishes while the popup is open enables its button by itself. */
function useRunningFacts(sessionId: string): { replyRunning: boolean; messageWaiting: boolean; commandsRunning: number; helpersRunning: number } {
  const store = useChatStore();
  const helpers = useSpecialistSummary(sessionId).working;
  const sub = useCallback((cb: () => void) => store.subscribeSession(sessionId, cb), [store, sessionId]);
  const replyRunning = useSyncExternalStore(sub, () => !!store.getSession(sessionId).isThinking);
  // WHY a command that belongs to a helper is not counted a second time: the helper line already says the helper's work stops.
  const commandsRunning = useSyncExternalStore(sub, () => backgroundCommandList(store.getSession(sessionId)).filter((c) => c.status === 'running' && !c.ownerHelper && !c.viewOnly).length);
  const messageWaiting = useSyncExternalStore(sub, () => store.getSession(sessionId).queuedMessages.length > 0);
  return { replyRunning, messageWaiting, commandsRunning, helpersRunning: helpers };
}


/** The steps after the person confirms "Move to <device>", with no screen in them so they can be tested: ask the engine to move, open the chat on the other device, then close this window's old copy.
 *  WHY it never stops because the popup is gone (it used to, and the window was left on "No active session" with the chat shown nowhere): the move ENDS the chat's session on this device, which removes this popup's own
 *  chat view and unmounts the popup in the middle of these calls. Everything below is plain calls and runs to its end; `shown()` only decides whether a failure can be drawn in the popup. */
export interface FollowMoveDeps {
  moveChat: () => Promise<{ ok: true; chatId: string } | { ok: false; failure: MeshFailure }>;
  openChat: (chatId: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
  destroyOld: () => void;
  shown: () => boolean;
  tries?: number; gapMs?: number;
  onMoveFailed: (failure: MeshFailure) => void;
  onOpenFailed: (chatId: string, popupStillShown: boolean) => void;
  onDone: () => void;
}
// WHY not exported: only followMove below uses it; knip counts a dormant export as dead code.
async function openAfterMove(d: Pick<FollowMoveDeps, 'openChat' | 'tries' | 'gapMs'>, chatId: string): Promise<boolean> {
  for (let i = 0; i < (d.tries ?? OPEN_TRIES); i++) {
    let r: { ok: true } | { ok: false; reason: string };
    try { r = await d.openChat(chatId); } catch { return false; }
    if (r.ok) return true;
    // the engine's list still names the old device for a moment: ask again (these two words mean "not there yet")
    if (r.reason !== 'runs-here' && r.reason !== 'no-such-chat') return false;
    await new Promise((res) => setTimeout(res, d.gapMs ?? OPEN_GAP_MS));
  }
  return false;
}
export async function followMove(d: FollowMoveDeps, moved?: { chatId: string }): Promise<void> {
  let chatId = moved?.chatId;
  if (!chatId) {
    let r: Awaited<ReturnType<FollowMoveDeps['moveChat']>>;
    try { r = await d.moveChat(); } catch { r = { ok: false, failure: { reason: 'error' } }; }
    if (!r.ok) { if (d.shown()) d.onMoveFailed(r.failure); return; }
    chatId = r.chatId;
  }
  if (!(await openAfterMove(d, chatId))) { d.onOpenFailed(chatId, d.shown()); return; }
  // WHY the old copy is closed only after the new one is open: a failed open leaves the person's only view of the chat in place.
  d.destroyOld();
  if (d.shown()) d.onDone();
}

type Step =
  | { kind: 'checking' }
  | { kind: 'ask'; facts: MeshMoveFacts | null }
  | { kind: 'busy' }
  | { kind: 'failed'; failure: MeshFailure; again: 'move' | 'open'; chatId?: string };

/** How many times the window asks "is the chat on the other device yet?" before it says so: the other device's claim reaches this one a moment after its answer. */
const OPEN_TRIES = 6;
const OPEN_GAP_MS = 800;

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
  const [step, setStep] = useState<Step>({ kind: 'checking' });
  const [report, setReport] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const fromRow = watch ? devices.find((d) => d.id === watch.hostDevice) : devices.find((d) => d.isThis);
  const fromName = fromHere ? 'this device' : (fromRow?.name ?? 'the other device');
  // A chat the window names by the version it watches, or (a chat that runs here) by the app's own session id.
  const req = useCallback((to: string) => (watch ? { version: watch.version, to } : { sessionId, to }), [watch, sessionId]);

  // The facts the engine can give (asked once when the popup opens). A refusal to answer is not an error: the popup then says only what the window itself knows.
  useEffect(() => {
    let live = true;
    const b = bridge();
    if (!b) { setStep({ kind: 'ask', facts: null }); return undefined; }
    void b.moveFacts(req(target.id)).then((r) => { if (live) setStep({ kind: 'ask', facts: r.ok ? r.facts : null }); }, () => { if (live) setStep({ kind: 'ask', facts: null }); });
    return () => { live = false; };
  }, [req, target.id]);

  const situation: MoveSituation = {
    fromHere, from: fromName, to: toHere ? 'this device' : target.name,
    // WHY nothing is said about a device that is off: what it was doing is not known, and the chat can only be taken from its last finished reply
    ...(fromHere || (watch && watch.state !== 'host-offline') ? running : { replyRunning: false, messageWaiting: false, commandsRunning: 0, helpersRunning: 0 }),
    projectNotShared: step.kind === 'ask' && !!step.facts?.projectNotShared,
    alwaysAllow: step.kind === 'ask' && !!step.facts?.alwaysAllow,
  };

  const deps = useCallback((): FollowMoveDeps => ({
    moveChat: () => bridge()!.moveChat(req(target.id)),
    openChat: (chatId) => bridge()!.openChat(chatId),
    // A chat that ran here ends here, cleanly, before the window shows the other device's copy; a chat watched from a third device just closes its watch (ipc/session.ts).
    destroyOld: () => { void window.claude.session.destroy(sessionId); },
    shown: () => alive.current,
    onMoveFailed: (failure) => setStep({ kind: 'failed', failure, again: 'move' }),
    onOpenFailed: (chatId, shownStill) => {
      if (shownStill) setStep({ kind: 'failed', failure: { reason: 'error' }, again: 'open', chatId });
      // the popup went with the old chat view: say so in the app's own notice instead of leaving a blank window
      else reportFailure({ what: 'show the chat on the other device (it was moved; open it from the Resume list)', cause: 'the chat did not open in time', where: 'MoveChat.followMove', show: 'toast' });
    },
    onDone: onClose,
  }), [req, target.id, sessionId, onClose]);

  const continueHere = useCallback(async () => {
    const b = bridge();
    if (!b || !watch) return;
    setStep({ kind: 'busy' });
    let ack: MeshContinueResult;
    // WHY a thrown call is the engine's plain 'error': no cause is known, so none is named (docs/error-message-standards.md).
    try { ack = await b.continueHere({ version: watch.version }); } catch { ack = { ok: false, failure: { reason: 'error' } }; }
    if (!alive.current) return;
    if (!ack.ok) { setStep({ kind: 'failed', failure: ack.failure, again: 'move' }); return; }
    clearNotSent(sessionId);
    if (!ack.resume) { setStep({ kind: 'failed', failure: { reason: 'error' }, again: 'move' }); return; }
    const switched = await resumeHere(ack.sessionId, ack.resume, sessionId);
    if (!alive.current) return;
    // A resume that did not start has already raised the app's own "Couldn't resume" notice with Try again; the popup closes and the chat stays as the person's only view.
    void switched;
    onClose();
  }, [watch, sessionId, onClose]);

  const moveAway = useCallback(async () => {
    if (!bridge()) return;
    setStep({ kind: 'busy' });
    await followMove(deps());
  }, [deps]);

  const confirm = (): void => { void (toHere ? continueHere() : moveAway()); };
  const retry = (): void => {
    if (step.kind !== 'failed') return;
    // WHY an open that failed is retried alone: the other device already took the chat over, so asking it to move again would be wrong.
    if (step.again === 'open' && step.chatId) { setStep({ kind: 'busy' }); void followMove(deps(), { chatId: step.chatId }); return; }
    confirm();
  };

  const title = toHere ? M.here : M.to(target.name);
  const refuses = step.kind === 'ask' && step.facts?.targetRefuses ? step.facts.targetRefuses : null;
  const lines = step.kind === 'ask' ? moveLines(situation) : [];
  const main = toHere ? M.here : M.to(target.name);
  return (
    <Dialog open onClose={onClose} busy={step.kind === 'busy'} size="panel" title={refuses ? M.cannot(target.name) : title} screen="chat/mesh-move-confirm">
      <OneJobCard actions={refuses ? (
        <Button variant="primary" onClick={onClose}>{M.ok}</Button>
      ) : (<>
        {/* WHY no main button while the error shows: its own Try again does the same thing, and two buttons for one action read as two choices. */}
        {step.kind !== 'failed' && <Button variant="primary" onClick={confirm} disabled={step.kind === 'checking' || step.kind === 'busy' || situation.replyRunning || !!situation.messageWaiting}>{step.kind === 'busy' ? (toHere ? M.workingHere : M.working(target.name)) : main}</Button>}
        <Button variant="secondary" onClick={onClose} disabled={step.kind === 'busy'}>{M.cancel}</Button>
      </>)}>
        {step.kind === 'failed' ? (
          <>
            <FailureNotice failure={step.failure} onRetry={retry} onReport={() => setReport(true)} />
            <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Move chat to another device' }} />
          </>
        ) : refuses ? (
          <OneJobText><FailureLine failure={{ reason: refuses }} /></OneJobText>
        ) : step.kind === 'checking' ? (
          <OneJobText><p>{M.checking}</p></OneJobText>
        ) : (
          <OneJobText>
            {lines.length === 0 ? <p>{M.none(toHere ? 'this device' : target.name)}</p> : (
              <ul className="space-y-1.5" data-move-lines="">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
            )}
          </OneJobText>
        )}
      </OneJobCard>
    </Dialog>
  );
}

/** A named refusal as one plain sentence (no invented cause: the words come from `failureWords`). */
function FailureLine({ failure }: { failure: MeshFailure }) {
  const w = failureWords(failure);
  return <FieldError as="p" size="2xs">{'message' in w ? w.message : 'This step did not finish.'}</FieldError>;
}
