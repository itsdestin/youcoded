// Switching a Claude Code chat's model: the guarded send, the check that the next reply used it, and quiet repair when
// Claude reports another model than the status bar shows.
import { useState, useEffect, useRef, useCallback } from 'react';
import { MODELS, type ModelAlias } from '../components/StatusBar';
import { supportsAliasCycling } from '../components/model-chip';
import { isTypingTarget } from '../utils/is-typing-target';
import { usePopupOpen } from './use-esc-close';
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
  // WHY with its chat: the person can move to another chat before the reply that proves the switch.
  const [pending, setPending] = useState<{ sessionId: string; model: ModelAlias } | null>(null);
  const consecutiveFailures = useRef(0);
  // Replies from the turn already running still carry the old model.
  const postSwitchTurnReady = useRef(false);
  // A closed or moved chat takes its pending check with it.
  const forgetPendingSwitch = useCallback((closedId: string) => {
    setPending((prev) => (prev?.sessionId === closedId ? null : prev));
  }, []);

  const rememberSessionModel = useCallback((sid: string, m: ModelAlias) => {
    registry.dispatch({ type: 'switchedModel', id: sid, model: m });
  }, [registry]);

  // The one way to switch (picker, Shift+Space, typed /model).
  const switchSessionModel = useCallback((sid: string, target: ModelAlias, typed = false): 'sent' | 'blocked' | 'ineligible' => {
    // Native/shell sessions cannot take CC aliases.
    if (!supportsAliasCycling(sessions.find((s) => s.id === sid))) return 'ineligible';
    // Guarded send first, so the chip stays truthful. `typed` draws the "Model switched" line on every screen.
    if (!guardedPtySend(sid, `/model ${target}\r`, typed ? 'model-switch' : undefined)) return 'blocked';
    rememberSessionModel(sid, target);
    setPending({ sessionId: sid, model: target });
    // Verify only from the next user turn.
    postSwitchTurnReady.current = false;
    // Persisted optimistically; a later mismatch overwrites it with the actual model.
    window.claude.model?.setPreference(target);
    return 'sent';
  }, [guardedPtySend, sessions]);

  // "Try again" reaches the latest switcher through this without re-subscribing the verify effect.
  const switchModelRef = useRef<typeof switchSessionModel | null>(null);
  switchModelRef.current = switchSessionModel;
  const [modelReportOpen, setModelReportOpen] = useState(false);

  const cycleModelRef = useRef<(() => void) | null>(null);
  const cycleModel = useCallback(() => {
    if (!sessionId) return;
    // 'unknown' gives -1, which wraps to index 0.
    const idx = MODELS.indexOf(currentModel as ModelAlias);
    const next = MODELS[(idx + 1) % MODELS.length];
    switchSessionModel(sessionId, next);
  }, [currentModel, sessionId, switchSessionModel]);
  cycleModelRef.current = cycleModel;

  // Typed `/model` must never go as a chat message: it produces no turn to end the spinner (slash-command-dispatcher.ts).
  const handleModelSwitchCommand = useCallback((alias: ModelAlias): 'sent' | 'blocked' | 'ineligible' => {
    if (!sessionId) return 'ineligible';
    return switchSessionModel(sessionId, alias, true);
  }, [sessionId, switchSessionModel]);

  // With a popup open the key is the popup's (Space presses its button), not the hidden chat's. Same rule as
  // Shift+Tab (usePermissionCycling): a floating card beside the chat only counts with focus inside it.
  const popupOpen = usePopupOpen();
  useEffect(() => {
    // One switch per press. Tracked here as well as e.repeat, which Linux does not reliably set.
    let held = false;
    const handler = (e: KeyboardEvent) => {
      // Shift+Space is ordinary typing in a text box; in a popup it must not change the model behind it (as Shift+Tab).
      if (isTypingTarget(e.target as Element) || popupOpen({ coveringOnly: true }) || (e.target as Element).closest?.('[role="dialog"]')) return;
      if (e.shiftKey && e.key === ' ') {
        e.preventDefault();
        if (e.repeat || held) return;
        held = true;
        cycleModelRef.current?.();
      }
    };
    const released = (e: KeyboardEvent) => { if (e.key === ' ') held = false; };
    const lostFocus = () => { held = false; };
    window.addEventListener('keydown', handler, true);
    window.addEventListener('keyup', released, true);
    window.addEventListener('blur', lostFocus);
    return () => {
      window.removeEventListener('keydown', handler, true);
      window.removeEventListener('keyup', released, true);
      window.removeEventListener('blur', lostFocus);
    };
  }, [popupOpen]);

  // Verify against the transcript.
  useEffect(() => {
    if (!pending) return;
    const { sessionId: switchedId, model: wantedModel } = pending;

    const handler = window.claude.on.transcriptEvent?.((event) => {
      if (!event || event.sessionId !== switchedId) return;

      if (event.type === 'user-message') {
        postSwitchTurnReady.current = true;
        return;
      }

      if (event.type !== 'assistant-text' || !event.data?.model) return;
      // Skip the turn already in flight.
      if (!postSwitchTurnReady.current) return;

      const actualModel = event.data.model;
      // `<synthetic>` is Claude Code talking (usage limit, "run /login"): wait for a real model.
      if (isPlaceholderModelId(actualModel)) return;
      const matches = claudeAliasForModelId(actualModel) === wantedModel;
      if (matches) {
        setPending(null);
        consecutiveFailures.current = 0;
      } else {
        const actual = claudeAliasForModelId(actualModel);
        // Revert the session and the preference to what Claude actually uses.
        if (actual) {
          rememberSessionModel(switchedId, actual);
          window.claude.model?.setPreference(actual);
        }
        const failures = consecutiveFailures.current + 1;
        consecutiveFailures.current = failures;
        setPending(null);
        // Stays until closed (the next message quietly uses the old model): Try again, or a second time Report bug.
        const wanted = wantedModel.charAt(0).toUpperCase() + wantedModel.slice(1);
        if (failures >= 2) {
          announce(modelSwitchFailedAgain(wanted), { action: { label: 'Report bug', onClick: () => setModelReportOpen(true) }, untilClosed: true });
        } else {
          announce(modelSwitchFailed(wanted), { action: { label: 'Try again', onClick: () => { switchModelRef.current?.(switchedId, wantedModel); } }, untilClosed: true });
        }
      }
    });

    return () => {
      if (handler) {
        window.claude.off?.('transcript:event', handler);
      }
    };
  }, [pending, rememberSessionModel]);

  // Silently match the chip to what Claude used (terminal /model, rate-limit downshift, resume). Writes nothing to the
  // terminal; off while a switch is being checked.
  const activeSessionModel = useActiveSessionModel(sessionId);
  useEffect(() => {
    if (!sessionId || pending?.sessionId === sessionId) return;
    // A taken-over chat keeps its messages: repairing it would save a preference nobody chose.
    if (registry.get().moved.has(sessionId)) return;
    if (!activeSessionModel) return;

    const currentAlias = sessionModels.get(sessionId);
    // Direct compare, so an "unknown" chip is repaired too.
    if (currentAlias !== activeSessionModel) {
      (window.claude as any).model?.setPreference(activeSessionModel);
      registry.dispatch({ type: 'model', id: sessionId, model: activeSessionModel });
    }
  }, [sessionId, activeSessionModel, sessionModels, pending]);

  return { switchSessionModel, handleModelSwitchCommand, modelReportOpen, setModelReportOpen, forgetPendingSwitch };
}
