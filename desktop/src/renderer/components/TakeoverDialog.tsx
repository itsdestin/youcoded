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
    // Bold just the device name within `lead` for the two richer phases —
    // the copy module returns plain interpolated strings (no JSX
    // dependency, so its output stays pinnable); splitting here is the only
    // place that needs to know about the `font-medium` span.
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
        {/* WHY titled, with the ✕ (final-fixes#Q-TO, Destin approved "Take over this conversation?"
            / "That device can't be reached": it was the one popup with no title and no ✕) and the
            shared one-job layout (popup-cards-2/-3): one card holding the words and the stacked
            buttons, main on top, in every phase. Wording unchanged. */}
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
            // Every phase boxed alike (popup-cards-6#T-1, Destin: ask/taken back "should have the
            // box/card styling of no answer/cant reach") — no short-question exception here.
            return <OneJobCard actions={actions}>
              <OneJobText><p>{boldDevice(copy.lead)}{infoTip}</p>{copy.consequence && <p>{copy.consequence}</p>}</OneJobText>
            </OneJobCard>;
          })()}
        </Dialog>
      </>
    );
}
