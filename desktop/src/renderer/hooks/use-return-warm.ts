// Coming back to a local chat whose model was unloaded (15 idle minutes): clicking in or
// typing asks main to load it and re-read the chat, so the reply is not minutes slower.
// Asked once per sleep; listens only while visible and unloaded.
import { useEffect, useRef, type RefObject } from 'react';
import type { EngineModelState } from '../../shared/engine-types';

export interface ReturnWarmInput {
  rootRef: RefObject<HTMLElement | null>;
  sessionId: string;
  visible: boolean;
  modelId: string | null | undefined;
  modelState: EngineModelState | null;
  /** It was loaded before, so "not loaded" means asleep, not new. */
  everResident: boolean;
  /** A running reply loads the model itself. */
  isThinking: boolean;
  load: (modelId: string, sessionId: string) => void;
}

export function useReturnWarm(input: ReturnWarmInput): void {
  const { rootRef, sessionId, visible, modelId, modelState, everResident, isThinking, load } = input;
  const away = visible && !!modelId && everResident && !isThinking
    && (modelState === 'sleeping' || modelState === 'unloaded');
  // The sleep already answered.
  const asked = useRef(false);
  const wasVisible = useRef(visible);
  const shownAt = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (modelState === 'loaded' || modelState === 'loading') asked.current = false;
  }, [modelState]);

  useEffect(() => {
    // A window, not the exact switch: a hidden chat's state catches up just after it is shown.
    if (visible && !wasVisible.current) shownAt.current = Date.now();
    wasVisible.current = visible;
    const cameIntoView = visible && Date.now() - shownAt.current < 2_000;
    if (!away || !modelId) return;
    const go = () => {
      if (asked.current) return;
      asked.current = true;
      loadRef.current(modelId, sessionId);
    };
    // Switching to this chat IS clicking back into it.
    if (cameIntoView) { go(); return; }
    const root = rootRef.current;
    if (!root) return;
    root.addEventListener('pointerdown', go, { passive: true });
    root.addEventListener('focusin', go);
    root.addEventListener('keydown', go);
    return () => {
      root.removeEventListener('pointerdown', go);
      root.removeEventListener('focusin', go);
      root.removeEventListener('keydown', go);
    };
  }, [away, visible, modelId, sessionId, rootRef]);
}
