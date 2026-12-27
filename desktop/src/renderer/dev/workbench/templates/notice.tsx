/**
 * @name Notice and error box
 * @kind surface template
 * @job Tells someone about a problem, a warning or a fact, with what they can do about it inside the box.
 * @picture template/notice
 * @instead A hand-made tinted box, red words, buttons outside the box, or words wrapped early to make room for a button
 * @surfaces settings/sync#auth-error, marketplace/detail/install#failed, settings/performance
 * @dont dont/notice
 * @approved yes
 * @question Should it be listed under Components instead? Its look is settled.
 */
import { Button, Callout, ErrorState } from '../../../components/ui';

export function InfoNotice({ onRestart }: { onRestart: () => void }) {
  return (
    <Callout tone="info" actions={<Button size="sm" onClick={onRestart}>Restart now</Button>}>
      Restart YouCoded to finish updating.
    </Callout>
  );
}

export function WarningNotice({ onShow }: { onShow: () => void }) {
  return (
    <Callout tone="warning" actions={<Button size="sm" onClick={onShow}>Show conversations</Button>}>
      3 conversations are too big to sync, so they stay on this computer.
    </Callout>
  );
}

export function ErrorNotice({ onRetry }: { onRetry: () => void }) {
  return <ErrorState message="Your calendar couldn’t be loaded because the server didn’t answer." onRetry={onRetry} />;
}

/** `details` is the raw failure text. It never goes in the sentence. The box places the rest: Details on its own line, and
 *  the button beside a one-line message in a wide box, else under Details: a single button full width unless the box is very wide,
 *  two buttons full width only in a narrow box. */
export function ErrorWithDetailsNotice({ details, onRetry }: { details: string; onRetry: () => void }) {
  return <ErrorState message="The backup didn’t finish. Your last backup is still safe." details={details} onRetry={onRetry} />;
}

/** Only when nothing is known about the cause. */
export function UnknownErrorNotice({ onReportBug, onDiagnose }: { onReportBug: () => void; onDiagnose: () => void }) {
  return (
    <ErrorState title="This page couldn’t be opened" explainer="Everything saved in it is still there."
      onReportBug={onReportBug} onDiagnose={onDiagnose} />
  );
}

/** The slim box, across the foot of the item it is about. */
export function SlimNotice({ onFix }: { onFix: () => void }) {
  return (
    <Callout compact tone="warning" actions={<Button size="sm" onClick={onFix}>Choose folder</Button>}>
      This folder has moved.
    </Callout>
  );
}
