// Asks before taking a conversation another device is using. Three situations, worded apart (takeover-dialog-copy.ts):
// 'confirm' asks; 'force' asks after a delivered request went unanswered; 'undeliverable' never reached the holder, so
// it must not blame that device for not responding.
import { AnchorTip, Button, Dialog, OneJobCard, OneJobText } from './ui';
import { takeoverDialogCopy, HANDOFF_EXPLANATION } from './takeover-dialog-copy';
import { useTakeoverPrompts } from '../hooks/use-takeover-prompts';

export function TakeoverDialog({ prompt, onAnswer }: {
  prompt: NonNullable<ReturnType<typeof useTakeoverPrompts>['prompt']>;
  onAnswer: (takeOver: boolean) => void;
}) {
    const copy = takeoverDialogCopy(prompt.phase, prompt.device);
    // Bolds the device name here, so the copy module stays plain strings.
    const boldDevice = (text: string) => {
      const idx = text.indexOf(prompt.device);
      if (idx === -1) return text;
      return (
        <>
          {text.slice(0, idx)}
          <span className="font-medium">{prompt.device}</span>
          {text.slice(idx + prompt.device.length)}
        </>
      );
    };
    const infoTip = (
      <AnchorTip label="How taking over works" title="Taking over a conversation" className="ml-1 -mb-px align-middle">
        <p>{HANDOFF_EXPLANATION}</p>
      </AnchorTip>
    );
    return (
      <>
        {/* Titled, with the ✕, like the other one-job popups. */}
        <Dialog
          screen={`chat/takeover/${prompt.phase}`}
          open
          onClose={() => onAnswer(false)}
          size="panel"
          title={prompt.phase === 'undeliverable' ? 'That device can’t be reached' : 'Take over this conversation?'}
        >
          {(() => {
            const actions = <>
              <Button onClick={() => onAnswer(true)}>{prompt.phase === 'claim-denied' ? 'Try again' : 'Take over'}</Button>
              <Button variant="secondary" onClick={() => onAnswer(false)}>{prompt.phase === 'claim-denied' ? 'Leave it' : 'Never mind'}</Button>
            </>;
            // Every phase is boxed alike.
            return <OneJobCard actions={actions}>
              <OneJobText><p>{boldDevice(copy.lead)}{infoTip}</p>{copy.consequence && <p>{copy.consequence}</p>}</OneJobText>
            </OneJobCard>;
          })()}
        </Dialog>
      </>
    );
}
