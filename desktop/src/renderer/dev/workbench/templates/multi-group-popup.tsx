/**
 * @name Popup with several groups
 * @kind surface template
 * @job A longer popup: a small label over each card, the cards scroll, the buttons stay on the bottom line.
 * @picture template/multi-group-popup
 * @instead Buttons under the last card, a line above the buttons, or a label that repeats the title
 * @surfaces chat/close-session, settings/development/bug-report, app/unsaved-before-quit
 * @dont dont/multi-group-popup
 * @question Unpicked circles and switches that are off barely show. Give them an outline? (question/outlines-today, question/outlines-visible)
 */
import { useState } from 'react';
import { Button, CARD_LEVEL_1, Dialog, OneJobLabel, RadioGroup, SectionLabel, SegmentedTabs, SettingRow, TextInput, Toggle } from '../../../components/ui';

const PLACES = [
  { id: 'drive', title: 'Google Drive', description: 'You can open it from any device.' },
  { id: 'disk', title: 'A drive plugged into this computer', description: 'It only backs up while the drive is plugged in.' },
];

export function NewBackupPopup({ onCreate, onClose }: { onCreate: () => void; onClose: () => void }) {
  const [name, setName] = useState('Weekly backup');
  const [place, setPlace] = useState('drive');
  const [chats, setChats] = useState(true);
  const [files, setFiles] = useState(true);
  const [often, setOften] = useState('week');
  const named = name.trim().length > 0;
  const create = () => { if (named) onCreate(); };
  return (
    <Dialog open onClose={onClose} title="New backup" screen="template/multi-group-popup" onEnter={create}
      footer={
        <div className="flex flex-col gap-2" data-parts-agree="popup buttons">
          <Button disabled={!named} title={named ? undefined : 'Enter a name to continue'} onClick={create}>Create backup</Button>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
        </div>
      }>
      <section>
        <SectionLabel className="mb-2">Basics</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
          <div>
            <OneJobLabel htmlFor="backup-name">Name</OneJobLabel>
            <TextInput id="backup-name" value={name} onChange={(e) => setName(e.target.value)} className="w-full" />
          </div>
          <div>
            <div className="text-xs font-medium text-fg mb-1.5">Schedule</div>
            <SegmentedTabs variant="nested" aria-label="Schedule" value={often} onChange={setOften}
              tabs={[{ id: 'day', label: 'Daily' }, { id: 'week', label: 'Weekly' }, { id: 'month', label: 'Monthly' }]} />
          </div>
        </div>
      </section>
      <section>
        <SectionLabel className="mb-2">Location</SectionLabel>
        <RadioGroup options={PLACES.map((p) => p.id)} value={place} onChange={setPlace} aria-label="Location" className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          {PLACES.map((p) => (
            <SettingRow key={p.id} variant="item" title={p.title} description={p.description}
              selected={place === p.id} onSelect={() => setPlace(p.id)} radioTabIndex={place === p.id ? 0 : -1} />
          ))}
        </RadioGroup>
      </section>
      <section>
        <SectionLabel className="mb-2">What to include</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          <SettingRow variant="item" title="Conversations" description="Every conversation on this computer, with its tags and notes."
            control={<Toggle checked={chats} onChange={setChats} aria-label="Conversations" />} />
          <SettingRow variant="item" title="Project files" description="Everything in your projects’ folders (about 3 GB)."
            control={<Toggle checked={files} onChange={setFiles} aria-label="Project files" />} />
        </div>
      </section>
    </Dialog>
  );
}
