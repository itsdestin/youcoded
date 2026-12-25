/**
 * @name Settings group
 * @kind surface template
 * @job A few related settings: a small label over one card of rows, a row that folds open, a follow-up button.
 * @picture template/settings-group, template/settings-group#open
 * @instead Switches and words straight on the popup, or a line between settings
 * @surfaces settings/remote, settings/performance#fold-open, settings/development/bug-report
 * @dont dont/settings-group
 * @question Destin has not picked between this and the plain rows in template/settings-group-plain-rows.
 */
import { useState } from 'react';
import { Button, CARD_LEVEL_1, FoldRow, SectionLabel, SegmentedTabs, SettingRow, Toggle } from '../../../components/ui';

export function RemindersGroup({ onTest }: { onTest: () => void }) {
  const [summary, setSummary] = useState(true);
  const [sound, setSound] = useState(false);
  const [repeat, setRepeat] = useState('once');
  return (
    <section>
      <SectionLabel className="mb-2">Reminders</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
        <SettingRow variant="item" title="Morning summary" description="A list of today’s plans when you open YouCoded."
          control={<Toggle checked={summary} onChange={setSummary} aria-label="Morning summary" />} />
        <SettingRow variant="item" title="Play a sound" description="You will hear it even when YouCoded is behind another window."
          control={<Toggle checked={sound} onChange={setSound} aria-label="Play a sound" />} />
        <FoldRow title="Missed reminders">
          <SegmentedTabs variant="nested" aria-label="Missed reminders" value={repeat} onChange={setRepeat}
            tabs={[{ id: 'never', label: 'Skip' }, { id: 'once', label: 'Show once' }, { id: 'hourly', label: 'Every hour' }]} />
        </FoldRow>
        <Button variant="secondary" className="w-full" onClick={onTest}>Send a test reminder</Button>
      </div>
    </section>
  );
}
