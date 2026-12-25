/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Popup with several groups
 * @picture dont/multi-group-popup
 * @mistake The popup’s own buttons sit inside the last card.
 * @said “if the buttons at the bottom apply to an entire popup with multiple sections, they should remain at the bottom” (popup-cards-3#Q-1)
 * @copy template/multi-group-popup
 */
import { Button, CARD_LEVEL_1, Dialog, OneJobLabel, SectionLabel, SettingRow, TextInput, Toggle } from '../../../components/ui';

export function DontMultiGroupPopup({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="New backup" screen="dont/multi-group-popup">
      <section>
        <SectionLabel className="mb-2">Basics</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3`}>
          <OneJobLabel htmlFor="dont-backup-name">Name</OneJobLabel>
          <TextInput id="dont-backup-name" defaultValue="Weekly backup" className="w-full" />
        </div>
      </section>
      <section>
        <SectionLabel className="mb-2">What to include</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          <SettingRow variant="item" title="Conversations" description="Every chat on this computer, with its tags and notes." control={<Toggle checked onChange={() => {}} aria-label="Conversations" />} />
          <SettingRow variant="item" title="Project files" description="Everything in your projects’ folders (about 3 GB)." control={<Toggle checked onChange={() => {}} aria-label="Project files" />} />
          <Button className="w-full" onClick={onClose}>Create backup</Button>
          <Button variant="secondary" className="w-full" onClick={onClose}>Cancel</Button>
        </div>
      </section>
    </Dialog>
  );
}
