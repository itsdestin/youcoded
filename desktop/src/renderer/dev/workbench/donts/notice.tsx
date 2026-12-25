/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Notice and error box
 * @picture dont/notice
 * @mistake Red words loose in the card, with the buttons outside.
 * @said “the try again/details buttons should be inside the sync error box … text should be black/grey, not red” (settings-pieces#P-2)
 * @copy template/notice
 */
import { Button, CARD_LEVEL_1, SectionLabel, SettingRow, Toggle } from '../../../components/ui';

export function DontNotice() {
  return (
    <section>
      <SectionLabel className="mb-2">Main backup</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        <SettingRow header variant="item" title="GitHub" description="Last backed up yesterday." control={<Toggle checked onChange={() => {}} aria-label="GitHub backup" />} />
        <p className="text-xs text-destructive-fg">The backup didn’t finish. Your last backup is still safe.</p>
      </div>
      <div className="flex gap-2 mt-2">
        <Button size="sm" variant="secondary">Try again</Button>
        <Button size="sm" variant="secondary">Show details</Button>
      </div>
    </section>
  );
}
