// Two ways to draw one thing, side by side, for choices still open. Photo-only; never copied.
// `shoot 'question/*'`.
import { useState, type ReactNode } from 'react';
import { Button, Callout, CARD_LEVEL_1, Chip, Pill, RadioGroup, SectionLabel, SettingRow, Toggle } from '../../../components/ui';
import { ChipRow } from '../../../components/marketplace/FactChips';
import { TagChip } from '../../../components/tags/TagChip';
import { ScreenMark } from '../../../shoot-mode';
import { PopupSurface, Sheet } from '../templates/frames';
import { FullScreen } from '../templates/full-screen';
import { EmptyNotesList, FirstTimeCard } from '../templates/empty-loading-error';
import { NoteIcon } from '../../../components/Icons';

type Scene = (close: () => void, name: string) => ReactNode;
const noop = () => {};
const sheet = (inner: ReactNode): Scene => (close, name) => <Sheet screen={name} onClose={close}><PopupSurface>{inner}</PopupSurface></Sheet>;

function LabelCard({ oneHeight = false, statusRight = false }: { oneHeight?: boolean; statusRight?: boolean }) {
  const same = oneHeight ? '!h-5 !py-0 !text-2xs !leading-none' : '';
  return (
    <div className="layer-surface card-raised p-4 flex flex-col gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <span className={`text-base font-medium text-fg truncate ${statusRight ? 'flex-1' : ''}`}>Kitchen plans</span>
        <Pill tone="ok" dot className={same}>Synced</Pill>
      </div>
      <div className="flex min-w-0"><ChipRow>{['9 files', '4 chats', 'Changed today'].map((f) => <Chip key={f} className={same}>{f}</Chip>)}</ChipRow></div>
      <div className="flex items-center gap-1.5">
        <TagChip tag={{ label: 'home', color: 'tag-green' }} className={same} />
        <TagChip tag={{ label: 'urgent', color: 'tag-red' }} className={same} />
      </div>
    </div>
  );
}

function OneButtonNotice({ full = false }: { full?: boolean }) {
  return (
    <section>
      <SectionLabel className="mb-2">Calendar</SectionLabel>
      <Callout tone="danger" actionsPlacement={full ? 'below' : 'right'} actions={<Button size="sm" className={full ? 'w-full sm:w-auto' : ''}>Try again</Button>}>
        Your calendar couldn’t be loaded because the server didn’t answer.
      </Callout>
    </section>
  );
}

const PLACES = [['drive', 'Google Drive'], ['disk', 'A drive plugged into this computer']];
const OUTLINES = '[data-visible-outlines] :is([role=radio], [role=switch])[aria-checked=false] { border-color: var(--fg-muted); }';

function PickersAndSwitches({ visible = false }: { visible?: boolean }) {
  const [place, setPlace] = useState('drive');
  const [on, setOn] = useState({ morning: true, sound: false });
  return (
    <div className="space-y-4" data-visible-outlines={visible ? '' : undefined}>
      <style>{OUTLINES}</style>
      <section>
        <SectionLabel className="mb-2">Location</SectionLabel>
        <RadioGroup options={PLACES.map(([id]) => id)} value={place} onChange={setPlace} aria-label="Location" className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          {PLACES.map(([id, title]) => <SettingRow key={id} variant="item" title={title} selected={place === id} onSelect={() => setPlace(id)} radioTabIndex={place === id ? 0 : -1} />)}
        </RadioGroup>
      </section>
      <section>
        <SectionLabel className="mb-2">Reminders</SectionLabel>
        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
          <SettingRow variant="item" title="Morning summary" control={<Toggle checked={on.morning} onChange={(morning) => setOn({ ...on, morning })} aria-label="Morning summary" />} />
          <SettingRow variant="item" title="Play a sound" control={<Toggle checked={on.sound} onChange={(sound) => setOn({ ...on, sound })} aria-label="Play a sound" />} />
        </div>
      </section>
    </div>
  );
}

const emptyScreen = (inner: ReactNode): Scene => (close, name) => (
  <FullScreen active="pages" title="Notes" icon={<NoteIcon />} onBack={close} onSettings={noop}><ScreenMark name={name} />{inner}</FullScreen>
);

export const QUESTION_SCENES: Record<string, Scene> = {
  'question/heights-today': sheet(<LabelCard />),
  'question/heights-same': sheet(<LabelCard oneHeight />),
  'question/status-beside-name': sheet(<LabelCard />),
  'question/status-far-right': sheet(<LabelCard statusRight />),
  'question/notice-button-right': sheet(<OneButtonNotice />),
  'question/notice-button-full': sheet(<OneButtonNotice full />),
  'question/empty-list-line': emptyScreen(<div className="p-4"><EmptyNotesList onStart={noop} /></div>),
  'question/empty-list-card': emptyScreen(<div className="p-4"><h2 className="text-base font-medium text-fg px-1">Shared with you</h2><FirstTimeCard title="No one has shared a note with you yet" text="Notes that people share with you show here." action="Share a note" onStart={noop} /></div>),
  'question/outlines-today': sheet(<PickersAndSwitches />),
  'question/outlines-visible': sheet(<PickersAndSwitches visible />),
};
