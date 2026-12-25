/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Settings group
 * @picture dont/settings-group
 * @mistake Words and switches straight on the popup, with no card around them.
 * @said “all of the toggl/options should be grouped into a card or something somehow? i dont like the bare text there above the sound options on the plain popup backgroun” (popup-spacing#SP-1)
 * @copy template/settings-group
 */
import { SectionLabel, Toggle } from '../../../components/ui';

export function DontSettingsGroup() {
  const row = (title: string, on: boolean) => (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs font-medium text-fg">{title}</span>
      <Toggle checked={on} onChange={() => {}} aria-label={title} />
    </div>
  );
  return (
    <section className="space-y-3">
      <SectionLabel>Reminders</SectionLabel>
      <p className="text-xs text-fg-2">Choose how YouCoded reminds you about the things you planned.</p>
      {row('Morning summary', true)}
      {row('Play a sound', false)}
    </section>
  );
}
