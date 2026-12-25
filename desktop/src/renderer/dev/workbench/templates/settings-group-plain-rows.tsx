/**
 * @name Settings group with plain rows
 * @kind surface template
 * @job The second look the app uses for the same job.
 * @picture template/settings-group-plain-rows
 * @instead Mixing both looks in one popup
 * @surfaces chat/tags, chat/close-session
 * @dont dont/settings-group
 * @question Destin has not picked between this and the boxed rows in template/settings-group.
 */
import { useState } from 'react';
import { Button, CARD_LEVEL_1, SectionLabel, SettingRow, Toggle } from '../../../components/ui';

export function RemindersPlainGroup({ onTest }: { onTest: () => void }) {
  const [summary, setSummary] = useState(true);
  const [sound, setSound] = useState(false);
  return (
    <section>
      <SectionLabel className="mb-2">Reminders</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        <SettingRow header variant="item" title="Morning summary" description="A list of today’s plans when you open YouCoded."
          control={<Toggle checked={summary} onChange={setSummary} aria-label="Morning summary" />} />
        <SettingRow header variant="item" title="Play a sound" description="You will hear it even when YouCoded is behind another window."
          control={<Toggle checked={sound} onChange={setSound} aria-label="Play a sound" />} />
        <Button variant="secondary" className="w-full" onClick={onTest}>Send a test reminder</Button>
      </div>
    </section>
  );
}
