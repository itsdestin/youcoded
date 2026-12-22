// Switching a Claude Code chat's model: the one guarded send, the check that the next reply really used it, and the
// quiet repair when Claude reports a different model than the status bar shows.
import { pendingModelAfterClose } from '../state/closed-session-state';
import { useState, useEffect, useRef, useCallback } from 'react';
import { MODELS, type ModelAlias } from '../components/StatusBar';
import { supportsAliasCycling } from '../components/model-chip';
import { isTypingTarget } from '../utils/is-typing-target';
import { isPlaceholderModelId, claudeAliasForModelId } from '../../shared/model-ids';
import { useActiveSessionModel } from './useActiveSessionModel';
import { announce } from '../utils/announce';
import { modelSwitchFailed, modelSwitchFailedAgain } from '../utils/notice-words';
import type { SessionRegistry } from './useSessionRegistry';

export function useModelSwitching({ sessionId, sessions, sessionModels, currentModel, registry, guardedPtySend }: {
  sessionId: string | null;
  sessions: any[];
  sessionModels: ReadonlyMap<string, ModelAlias | 'unknown'>;
  currentModel: ModelAlias | 'unknown';
  registry: SessionRegistry;
  guardedPtySend: (sessionId: string, text: string, notice?: 'model-switch') => boolean;
}) {
  const [pendingModel, setPendingModel] = useState<ModelAlias | null>(null);
  // WHY a ref: the computer's pushes reach App through listeners registered once.
  const openSessionIdRef = useRef<string | null>(null); openSessionIdRef.current = sessionId;
  const consecutiveFailures = useRef(0);
  // Set once a new user turn starts after a switch: replies from the turn already running still carry the old model
  // and would read as a failed switch.
  const postSwitchTurnReady = useRef(false);
  // A chat that closes, or moves to another window, takes a switch still being checked on it with it.
  const forgetPendingSwitch = useCallback((closedId: string) => {
    setPendingModel((prev) => pendingModelAfterClose(prev, closedId, openSessionIdRef.current));
  }, []);

  const rememberSessionModel = useCallback((sid: string, m: ModelAlias) => {
    registry.dispatch({ type: 'switchedModel', id: sid, model: m });
  }, [registry]);

  // Shared core for any "switch THIS session to model X" flow — Shift+Space
  // cycling and the typed `/model <alias>` chat command both route through
  // this so the guarded PTY send, the optimistic pill update, and the
  // drift-verification handshake below stay in exactly ONE place.
  const switchSessionModel = useCallback((sid: string, target: ModelAlias, typed = false): 'sent' | 'blocked' | 'ineligible' => {
    // Native/shell sessions can't cycle CC aliases — see supportsAliasCycling
    // for the failure this prevents (a chip relabeled to a model the session
    // isn't running, plus a stray write to the global model preference).
    if (!supportsAliasCycling(sessions.find((s) => s.id === sid))) return 'ineligible';
    // Send first, guarded: while a prompt is pending, "/model …\r" would land
    // on CC's live Ink menu and answer it. Refusing BEFORE the optimistic
    // state writes also keeps the model pill truthful when nothing was sent.
    // `typed`: a /model command typed in the chat (not the picker or Shift+Space, which write the same bytes) tells the computer so, and the
    // computer draws its "Model switched to ..." divider on every screen (one-core R5-4a).
    if (!guardedPtySend(sid, `/model ${target}\r`, typed ? 'model-switch' : undefined)) return 'blocked';
    rememberSessionModel(sid, target);
    setPendingModel(target);
    // Fix: don't verify against in-flight events from the current turn —
    // wait until a new user turn starts so we know Claude is using the new model.
    postSwitchTurnReady.current = false;
    // Persist preference optimistically — the /model command is reliable,
    // verification is just a safety net. If verification later shows a
    // mismatch, the failure handler overwrites with the actual model.
    window.claude.model?.setPreference(target);
    return 'sent';
  }, [guardedPtySend, sessions]);

  // The "Try again" on a failed model switch reaches the latest switcher through this (the verify effect below must not re-subscribe for it).
  const switchModelRef = useRef<typeof switchSessionModel | null>(null);
  switchModelRef.current = switchSessionModel;
  const [modelReportOpen, setModelReportOpen] = useState(false);

  // Shift+Space cycles model in chat view
  const cycleModelRef = useRef<(() => void) | null>(null);
  const cycleModel = useCallback(() => {
    if (!sessionId) return;
    // currentModel may be 'unknown' — indexOf then legitimately returns -1,
    // which wraps to index 0 below, so cycling from an unknown state starts fresh.
    const idx = MODELS.indexOf(currentModel as ModelAlias);
    const next = MODELS[(idx + 1) % MODELS.length];
    switchSessionModel(sessionId, next);
  }, [currentModel, sessionId, switchSessionModel]);
  cycleModelRef.current = cycleModel;

  // Typed `/model <alias>` in chat — see slash-command-dispatcher.ts for why
  // this must never fall through to a normal chat-message send (the command
  // is Claude-Code-local and produces no turn to end the "thinking" spinner).
  const handleModelSwitchCommand = useCallback((alias: ModelAlias): 'sent' | 'blocked' | 'ineligible' => {
    if (!sessionId) return 'ineligible';
    return switchSessionModel(sessionId, alias, true);
  }, [sessionId, switchSessionModel]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Skip when a text input (or the CodeMirror editor) is focused —
      // Shift+Space is a normal typing combo and would fire accidentally
      // (spec §12.6).
      if (isTypingTarget(e.target as Element)) return;
      if (e.shiftKey && e.key === ' ') {
        e.preventDefault();
        cycleModelRef.current?.();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  // Verify model switch via transcript events.
  // Fix: (1) properly remove the listener on cleanup to prevent leaked handlers
  // that fire stale closures and cause repeated false "failed to switch" errors.
  // (2) Wait for a new user turn after the switch before verifying — events
  // from the in-flight turn still carry the old model and would false-alarm.
  useEffect(() => {
    if (!pendingModel) return;

    const handler = window.claude.on.transcriptEvent?.((event) => {
      if (!event || event.sessionId !== sessionId) return;

      // A user-message after the switch means the next assistant response
      // will reflect the new model — safe to verify from here on.
      if (event.type === 'user-message') {
        postSwitchTurnReady.current = true;
        return;
      }

      if (event.type !== 'assistant-text' || !event.data?.model) return;
      // Skip events from the turn that was already in-flight when we switched
      if (!postSwitchTurnReady.current) return;

      const actualModel = event.data.model;
      // Fix: a `<synthetic>` turn is CC talking, not a model — "You've hit your
      // session limit", "You're out of usage credits", "Please run /login". It
      // carries no evidence about which model the switch landed on, so
      // verifying against it produced "Couldn't switch to Sonnet" (and on a
      // second one, "Model switch failed again… report a bug") when the switch
      // had not failed at all. That is a guessed cause in a user-facing string
      // — see docs/error-message-standards.md. Stay pending and verify against
      // the next REAL turn instead.
      if (isPlaceholderModelId(actualModel)) return;
      // Shared helper (lowercases the id); same family match the status bar uses.
      const matches = claudeAliasForModelId(actualModel) === pendingModel;
      if (matches) {
        setPendingModel(null);
        consecutiveFailures.current = 0;
        // Preference already persisted optimistically in cycleModel
      } else {
        const actual = claudeAliasForModelId(actualModel);
        // Revert this session's model and persisted preference to what Claude is actually using
        if (actual) {
          if (sessionId) rememberSessionModel(sessionId, actual);
          window.claude.model?.setPreference(actual);
        }
        const failures = consecutiveFailures.current + 1;
        consecutiveFailures.current = failures;
        setPendingModel(null);
        // WHY announce + untilClosed (waiting-notice T2, owner's "needs you" rule): the next message quietly uses the old model, so
        // this stays until closed, with a button that does the useful thing — Try again, or (a second time) Report bug instead of
        // telling the person to type a diagnose command.
        const wanted = pendingModel.charAt(0).toUpperCase() + pendingModel.slice(1);
        const failedSid = sessionId;
        if (failures >= 2) {
          announce(modelSwitchFailedAgain(wanted), { action: { label: 'Report bug', onClick: () => setModelReportOpen(true) }, untilClosed: true });
        } else {
          announce(modelSwitchFailed(wanted), { action: { label: 'Try again', onClick: () => { if (failedSid) switchModelRef.current?.(failedSid, pendingModel as ModelAlias); } }, untilClosed: true });
        }
      }
    });

    // Fix: properly remove the IPC/WebSocket listener on cleanup so stale
    // closures don't accumulate and fire on future transcript events.
    return () => {
      if (handler) {
        window.claude.off?.('transcript:event', handler);
      }
    };
  }, [pendingModel, sessionId]);

  // Passive drift reconciliation: silently align the session pill with what
  // Claude actually used, whenever the transcript reveals they disagree.
  //
  // The verify-model-switch effect above only runs during a user-initiated
  // Shift+Space / picker flip (pendingModel !== null). This effect catches the
  // cases that flow doesn't see:
  //   - user typed `/model sonnet` directly into the terminal view
  //   - Claude Code auto-downshifted on rate-limit
  //   - session resume picked up a different model than was selected
  //
  // Walks the timeline back to the most recent assistant turn with a known
  // model (set by TRANSCRIPT_ASSISTANT_TEXT in Task 2.4 and reconfirmed by
  // TRANSCRIPT_TURN_COMPLETE in Task 2.3), maps it to a ModelAlias, and if it
  // disagrees with sessionModels[sessionId], silently updates both the pill
  // state AND the persisted preference. No PTY writes — we're reflecting
  // reality, not trying to change the backend model.
  //
  // Gated on !pendingModel so this doesn't race with the verify effect during
  // a user-initiated switch (the in-flight turn still carries the old model
  // and would cause this effect to undo the user's intent prematurely).
  //
  // Tranche 1: the timeline walk moved into useActiveSessionModel (a cached
  // store selector). That preserves BOTH of this effect's original triggers —
  // a transcript event that reveals a new model for the active session
  // (activeSessionModel dep), AND a session switch (sessionId dep, so switching
  // INTO a session that drifted while backgrounded still reconciles its pill) —
  // without AppInner re-rendering on every dispatch the way the old
  // [chatStateMap] dep forced. See the plan's Task 9 option (c).
  const activeSessionModel = useActiveSessionModel(sessionId);
  useEffect(() => {
    if (!sessionId || pendingModel) return;
    // Moved-session guard (merged from master's self-heal fix): a moved session
    // (Plan 2b Moved Gate) deliberately deletes its sessionModels entry while
    // KEEPING its timeline (destroyedHandler). Without this guard the loosened
    // check below would read that undefined entry as drift, fire a spurious
    // GLOBAL setPreference() for a session the user didn't pick and this window
    // no longer owns, and resurrect the map entry the gate just cleaned up.
    if (registry.get().moved.has(sessionId)) return;
    if (!activeSessionModel) return;

    const currentAlias = sessionModels.get(sessionId);
    // Compare directly, NOT `currentAlias && currentAlias !== …` (master's fix):
    // a session with NO map entry renders 'unknown' on the pill, but currentAlias
    // is `undefined` here — falsy — so the old truthiness gate skipped the repair
    // and the pill stayed stuck (red/unknown) forever. Direct comparison heals
    // both the explicit 'unknown' sentinel and the missing-entry case.
    if (currentAlias !== activeSessionModel) {
      // Drift detected — reconcile silently. Also the self-heal path for a pill
      // stuck on the 'unknown' sentinel: the moment a real model shows up in
      // the transcript, this overwrites it. setPreference persists to disk
      // (so next session boots with the correct default); the registry
      // updates the status-bar pill + Shift+Space cycle start point.
      (window.claude as any).model?.setPreference(activeSessionModel);
      registry.dispatch({ type: 'model', id: sessionId, model: activeSessionModel });
    }
  }, [sessionId, activeSessionModel, sessionModels, pendingModel]);

  return { switchSessionModel, handleModelSwitchCommand, modelReportOpen, setModelReportOpen, forgetPendingSwitch };
}
