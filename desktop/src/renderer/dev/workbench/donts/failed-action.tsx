/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Failed action
 * @picture dont/failed-action
 * @mistake Try again sits above the Details line, and two outlined buttons are left under the notice with no main one.
 * @said “the "try again" button should go below the details line … two light buttons with no primary button is bad” (gt-r1#E-2)
 * @copy component/failed-action
 */
import { Button, CARD_LEVEL_1, Dialog, FoldRow, SectionLabel } from '../../../components/ui';

export function DontFailedAction({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="Review email" size="document" screen="dont/failed-action"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary">Edit email</Button>
          <Button variant="secondary">Send email</Button>
        </div>
      }>
      <section>
        <SectionLabel className="mb-2">Your email</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-1.5`}>
          <div className="text-sm font-medium text-fg">Notes from Tuesday’s meeting</div>
          <p className="text-xs text-fg-2 leading-relaxed">Hi Maya, here are the three decisions we made and who is doing what. Could you check the dates before Friday?</p>
          <p className="text-2xs text-fg-muted pt-1">To maya@example.com</p>
        </div>
      </section>
      <div className="rounded-lg p-3 border bg-destructive/10 border-destructive/50">
        <div className="flex items-center gap-3">
          <p className="flex-1 min-w-0 text-xs text-fg-2">Your email wasn’t sent.</p>
          <Button size="sm">Try again</Button>
        </div>
        <FoldRow className="mt-2" title="Details">
          <p className="text-2xs text-fg-2 font-mono break-all">connect ETIMEDOUT 203.0.113.7:587</p>
        </FoldRow>
      </div>
    </Dialog>
  );
}
