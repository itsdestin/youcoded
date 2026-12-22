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

  // The one way to switch a chat's model (picker, Shift+Space, typed /model): guarded write, shown at once, then checked.
  const switchSessionModel = useCallback((sid: string, target: ModelAlias, typed = false): 'sent' | 'blocked' | 'ineligible' => {
    // Native/shell sessions can't cycle CC aliases — see supportsAliasCycling
    // for the failure this prevents (a chip relabeled to a model the session
    // isn't running, plus a stray write to the global model preference).
    if (!supportsAliasCycling(sessions.find((s) => s.id === sid))) return 'ineligible';
    // Guarded send first, so the chip stays truthful when nothing was sent. `typed` makes the computer draw its "Model switched"
    // line on every screen.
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
      // Shift+Space is ordinary typing in a text box.
      if (isTypingTarget(e.target as Element)) return;
      if (e.shiftKey && e.key === ' ') {
        e.preventDefault();
        cycleModelRef.current?.();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  // Checks the switch against the transcript, only from a turn started after it: one already running still names the old model.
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
      // A `<synthetic>` turn is Claude Code talking (usage limit, "run /login"), not a model: keep waiting for a real one.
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

  // Silently matches the chip to what Claude actually used (/model typed in the terminal, a rate-limit downshift, a resume).
  // Writes nothing to the terminal. Off while a switch is being checked, or it would undo it.
  const activeSessionModel = useActiveSessionModel(sessionId);
  useEffect(() => {
    if (!sessionId || pendingModel) return;
    // A taken-over chat has no model entry but keeps its messages: repairing it would save a preference nobody chose.
    if (registry.get().moved.has(sessionId)) return;
    if (!activeSessionModel) return;

    const currentAlias = sessionModels.get(sessionId);
    // Compared directly, so a chat with no entry ("unknown" on the chip) is repaired too.
    if (currentAlias !== activeSessionModel) {
      // Saved as the preference for new chats, and shown on the chip.
      (window.claude as any).model?.setPreference(activeSessionModel);
      registry.dispatch({ type: 'model', id: sessionId, model: activeSessionModel });
    }
  }, [sessionId, activeSessionModel, sessionModels, pendingModel]);

  return { switchSessionModel, handleModelSwitchCommand, modelReportOpen, setModelReportOpen, forgetPendingSwitch };
}
