/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Side panel, Full screen
 * @picture dont/side-panel-and-full-screen
 * @mistake A button in the top bar opens a popup over the chat, and only some rows have a box.
 * @said “popups over chat should only be opened from settings or status bar chips. top bar items should either open side panels or fullscreen pages. … i don't like that "new" all have their own cards, but "earlier" don't” (gt-r1#C-1)
 * @copy template/side-panel, template/full-screen
 */
import { Dialog, SectionLabel, SettingRow } from '../../../components/ui';

export function DontPopupFromTopBar({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="Reminders" screen="dont/side-panel-and-full-screen">
      <section>
        <SectionLabel className="mb-2">Today</SectionLabel>
        <div className="space-y-2">
          <SettingRow variant="item" title="Call the dentist" description="Before noon" />
          <SettingRow variant="item" title="Send Maya the notes" description="After the meeting" />
        </div>
      </section>
      <section>
        <SectionLabel className="mb-2">Later</SectionLabel>
        <div className="space-y-2">
          <SettingRow header variant="item" title="Renew the passport" description="Friday" />
          <SettingRow header variant="item" title="Water the plants" description="Saturday" />
        </div>
      </section>
    </Dialog>
  );
}
