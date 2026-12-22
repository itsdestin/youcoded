import { Button, Dialog, FieldError, OneJobCard, OneJobText } from './ui';
import { useEscClose } from '../hooks/use-esc-close';

/**
 * "Too long for the new model": one button summarizes on the CURRENT model then switches; X or Esc changes nothing.
 * A separate layer-3 dialog so Esc closes only this, not the picker. While summarizing, X/Esc interrupts it.
 */
export type ModelSwitchPromptState =
  | { kind: 'ask' }
  | { kind: 'working' }
  | { kind: 'error'; message: string };

export default function ModelSwitchPrompt({ open, currentLabel, targetLabel, state, onConfirm, onClose }: {
  open: boolean;
  currentLabel: string;
  targetLabel: string;
  state: ModelSwitchPromptState;
  onConfirm: () => void;
  onClose: () => void;
}) {
  useEscClose(open, onClose);
  const working = state.kind === 'working';
  return (
    <Dialog open={open} onClose={onClose} layer={3} size="panel" title="Switch model" screen="chat/model-picker/switch-model">
      <OneJobCard actions={
        <Button variant="primary" onClick={onConfirm} disabled={working}>
          {working ? 'Summarizing…' : 'Summarize and switch'}
        </Button>
      }>
        <OneJobText>
          <p>
            This chat is too long for <span className="font-medium text-fg">{targetLabel}</span>.{' '}
            <span className="font-medium text-fg">{currentLabel}</span> can summarize older messages first.
          </p>
          {working && (
            <p className="text-fg-muted" role="status">
              Summarizing… this can take a minute. Close to stop and stay on {currentLabel}.
            </p>
          )}
        </OneJobText>
        {state.kind === 'error' && (
          <FieldError as="p" size="2xs">{state.message}</FieldError>
        )}
      </OneJobCard>
    </Dialog>
  );
}

/** Every line says the model did not change. */
export function switchFailureMessage(reason: string, currentLabel: string, targetLabel: string, detail?: string): string {
  const stay = `Still using ${currentLabel}.`;
  switch (reason) {
    case 'turn-in-flight':
      return `Your assistant is still working. Wait for it to finish (or stop it), then try again. ${stay}`;
    case 'summary-failed':
      return `The summary didn't finish, so nothing changed. Try again. ${stay}`;
    case 'cannot-fit':
      return `Even after a summary, the most recent messages are too long for ${targetLabel}. ${stay}`;
    case 'too-small':
      return `${targetLabel} can't hold this chat's instructions and a reply. ${stay}`;
    case 'nothing-to-compact':
      return `There are no older messages to summarize, and the chat is too long for ${targetLabel}. ${stay}`;
    case 'not-live':
      return "This session isn't running, so the model can't be changed.";
    default:
      return detail ? `Couldn't switch models: ${detail}. ${stay}` : `Couldn't switch models. ${stay}`;
  }
}
