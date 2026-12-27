/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Failed action
 * @picture dont/failed-action
 * @mistake The notice sits above buttons that are still there, two outlined ones with no main one.
 * @said “… two light buttons with no primary button is bad” (gt-r1#E-2)
 * @copy component/failed-action
 */
import { Button, CARD_LEVEL_1, Dialog, ErrorState, SectionLabel } from '../../../components/ui';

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
      <ErrorState message="Your email wasn’t sent." details="connect ETIMEDOUT 203.0.113.7:587" onRetry={() => {}} />
    </Dialog>
  );
}
