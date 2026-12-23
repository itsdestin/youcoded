import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, StatusStrip } from './ui';

export const SPECIALIST_SETTINGS_EVENT = 'youcoded:open-specialist-settings';
export const SPECIALIST_DEFAULTS_CHANGED_EVENT = 'youcoded:specialist-defaults-changed';
// Destin's wording (specialist-safe-defaults S-2); the Specialists explainer says where it holds.
export const AUTOMATIC_SPECIALIST_MODEL_COPY = 'No Selection – Model will be chosen automatically';
const SPECIALIST_MODEL_UNAVAILABLE_PREFIX = 'SPECIALIST_MODEL_UNAVAILABLE:';
// Only the most recent card that opened Settings owns the next successful save.
let activeRecoveryOwner: symbol | null = null;

export function parseSpecialistModelUnavailable(error: string | undefined): 'budget' | 'frontier' | null {
  if (error === `${SPECIALIST_MODEL_UNAVAILABLE_PREFIX}budget`) return 'budget';
  if (error === `${SPECIALIST_MODEL_UNAVAILABLE_PREFIX}frontier`) return 'frontier';
  return null;
}

export interface SpecialistModelUnavailableProps {
  sessionId?: string;
  tier: 'budget' | 'frontier';
  agent: string;
  description: string;
  prompt: string;
  workDir?: string;
}

/** A recoverable Task refusal: stopped before a fallback could silently spend the expensive model. */
export default function SpecialistModelUnavailable({
  sessionId,
  tier,
  agent,
  description,
  prompt,
  workDir,
}: SpecialistModelUnavailableProps) {
  const owner = useRef(Symbol('specialist-recovery'));
  const [awaitingSelection, setAwaitingSelection] = useState(false);
  const [retryStatus, setRetryStatus] = useState<'idle' | 'sending' | 'queued' | 'resumed' | 'failed' | 'unknown'>('idle');

  const retry = useCallback(async () => {
    if (!sessionId || retryStatus === 'sending' || retryStatus === 'resumed') return;
    setRetryStatus('sending');
    try {
      // A new visible turn: replaying the failed call behind the model's back would
      // run a specialist the transcript never requested.
      const result = await window.claude.native.send(
        sessionId,
        `Try the ${agent} specialist again using the ${tier} specialist model. Original task: ${description}. Work folder: ${workDir || 'the current conversation folder'}. Brief: ${prompt}`,
      );
      setRetryStatus(result.status === 'sent' ? 'resumed' : result.status);
    } catch {
      // A rejected remote invoke may still have been sent: no one-click retry.
      setRetryStatus('unknown');
    }
  }, [agent, description, prompt, retryStatus, sessionId, tier, workDir]);

  useEffect(() => {
    const changed = (event: Event) => {
      const changedTier = (event as CustomEvent<{ tier?: string }>).detail?.tier;
      // Renderer-global: opening card B must disarm card A.
      if (awaitingSelection && activeRecoveryOwner === owner.current
          && (!changedTier || changedTier === tier)) {
        activeRecoveryOwner = null;
        setAwaitingSelection(false);
        void retry();
      }
    };
    window.addEventListener(SPECIALIST_DEFAULTS_CHANGED_EVENT, changed);
    return () => window.removeEventListener(SPECIALIST_DEFAULTS_CHANGED_EVENT, changed);
  }, [awaitingSelection, retry, tier]);

  useEffect(() => () => {
    if (activeRecoveryOwner === owner.current) activeRecoveryOwner = null;
  }, []);

  const openSettings = () => {
    activeRecoveryOwner = owner.current;
    setAwaitingSelection(true);
    // A window event: the card is many layers below App.
    window.dispatchEvent(new CustomEvent(SPECIALIST_SETTINGS_EVENT));
  };

  const action = retryStatus === 'failed' ? (
    <Button size="sm" onClick={() => void retry()}>Resume specialist</Button>
  ) : retryStatus === 'idle' ? (
    <Button size="sm" onClick={openSettings}>Choose specialist models</Button>
  ) : undefined;

  return (
    <div role="alert">
      <StatusStrip
        tone="warn"
        detail={retryStatus === 'failed'
          ? 'Your model was saved, but YouCoded couldn’t ask the assistant to start the specialist again. Resume when the conversation is ready.'
          : retryStatus === 'unknown'
            ? 'The request to start it again may have gone through. Check the conversation before resuming it.'
            : retryStatus === 'queued'
            ? 'Your model was saved. The specialist starts again when the assistant finishes its current reply.'
            : retryStatus === 'sending' || retryStatus === 'resumed'
              ? 'Your model was saved. The assistant is starting this specialist again.'
              : `This specialist wasn’t started. Choose a ${tier} specialist model so YouCoded doesn’t fall back to an expensive conversation model.`}
        action={action}
      >
        {retryStatus === 'failed'
          ? 'Specialist still paused.'
          : retryStatus === 'unknown'
            ? 'Couldn’t tell whether the specialist restarted.'
            : retryStatus === 'queued'
            ? 'Specialist starts again soon.'
            : retryStatus === 'sending' || retryStatus === 'resumed'
              ? 'Resuming specialist…'
              : 'A safe automatic model wasn’t available.'}
      </StatusStrip>
    </div>
  );
}
