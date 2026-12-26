// Every template and component on this list, opened by its picture name (`shoot 'template/*'`), and the
// mistakes in donts/ (`shoot 'dont/*'`). Photo-only build (index.tsx).
import { useState, type ReactNode } from 'react';
import { useScreenOpen, ScreenMark } from '../../../shoot-mode';
import { EscCloseProvider } from '../../../hooks/use-esc-close';
import { ArtifactProvider, createArtifactStore } from '../../../state/ArtifactContext';
import { GameProvider } from '../../../state/game-context';
import { CARD_LEVEL_1, SectionLabel, SettingRow } from '../../../components/ui';
import { MicIcon, NoteIcon } from '../../../components/Icons';
import { FolderIcon } from '../../../components/project-view/icons';
import { ChatFrame, PopupSurface, Sheet } from './frames';
import { COMPONENT_NAMES, DONT_NAMES, TEMPLATE_NAMES } from './names';
import { DeletePagePopup, RenamePagePopup } from './one-job-popup';
import { ErrorNotice, ErrorWithDetailsNotice, InfoNotice, SlimNotice, UnknownErrorNotice, WarningNotice } from './notice';
import { DownloadAction, ReviewEmailPopup } from './failed-action';
import { ButtonBesideText, FollowUpButton, RedConfirm, StackedButtons, StackedCostsMoney, StackedRedConfirm, ThreeButtons, TwoButtons } from './button-rows';
import { RemindersGroup } from './settings-group';
import { RemindersPlainGroup } from './settings-group-plain-rows';
import { NewBackupPopup } from './multi-group-popup';
import { VoiceDetailPage } from './detail-page';
import { VoiceGrid, type Voice } from './card-grid';
import { LanguageDropdown, NotebookPicker, StatusMenu } from './menus-and-lists';
import { VoiceList } from './pick-list-left-manage-row';
import { EmptyNotesList, FirstTimeCard, LoadingNotes, NotesScreenError, NothingPicked } from './empty-loading-error';
import { ProjectCard, SearchWithFilters } from './chips-pills-tags';
import { RemindersPanel } from './side-panel';
import { FullScreen } from './full-screen';
import { DontOneJobPopup } from '../donts/one-job-popup';
import { DontNotice } from '../donts/notice';
import { DontFailedAction } from '../donts/failed-action';
import { DontButtonRows } from '../donts/button-rows';
import { DontSettingsGroup } from '../donts/settings-group';
import { DontMultiGroupPopup } from '../donts/multi-group-popup';
import { DontDetailPage } from '../donts/detail-page';
import { DontCardGrid } from '../donts/card-grid';
import { DontMenusAndLists } from '../donts/menus-and-lists';
import { DontScreenError } from '../donts/empty-loading-error';
import { DontSearchWithFilters } from '../donts/chips-pills-tags';
import { DontPopupFromTopBar } from '../donts/side-panel-and-full-screen';

const noop = () => {};

const VOICES: Voice[] = [
  { id: 'amber', name: 'Amber', author: '@maya', language: 'English', installs: 1204, size: '82 MB', installed: true, description: 'A calm, warm voice for reading long replies aloud.' },
  { id: 'juniper', name: 'Juniper', author: '@theo', language: 'English and Spanish', installs: 860, size: '96 MB', installed: true, description: 'Bright and quick. It switches between English and Spanish in the middle of a sentence without slowing down.' },
  { id: 'slate', name: 'Slate', author: 'YouCoded', language: 'English', installs: 5310, size: '64 MB', installed: true, description: 'Low and steady, for listening at night.' },
  { id: 'willow', name: 'Willow', author: '@ines', language: 'French', installs: 412, size: '88 MB', installed: true, description: 'A clear Paris accent, recorded from short stories and radio plays.' },
];
const MORE: Voice[] = [
  { id: 'harbor', name: 'Harbor', author: '@sam', language: 'English', installs: 2950, size: '71 MB', description: 'A friendly storyteller for bedtime and long drives.' },
  { id: 'quill', name: 'Quill', author: '@noor', language: 'English and Arabic', installs: 377, size: '102 MB', description: 'Careful and exact. It is good with names, numbers and dates.' },
  { id: 'fern', name: 'Fern', author: 'YouCoded', language: 'German', installs: 1088, size: '79 MB', description: 'Soft and even, for articles and recipes.' },
];
const NOTEBOOKS = [
  { id: 'trip', name: 'Trip to Lisbon', description: 'Trains, places to stay and what to pack', notes: 14 },
  { id: 'kitchen', name: 'Kitchen plans', description: 'Measurements, quotes and paint colors', notes: 9 },
  { id: 'reading', name: 'Reading list', description: 'Books people told me to read', notes: 31 },
  { id: 'garden', name: 'Garden', description: 'What was planted where', notes: 1 },
];
const RAW_ERROR = 'connect ETIMEDOUT 203.0.113.7:587';

type Scene = (close: () => void, name: string) => ReactNode;

const PLACES = {
  Notes: { active: 'pages', icon: <NoteIcon /> },
  Voices: { active: 'pages', icon: <MicIcon /> },
  Projects: { active: 'projects', icon: <FolderIcon size={16} /> },
} as const;
/** A template inside the full screen, with the mark `shoot` looks for. */
const inScreen = (inner: ReactNode, title: keyof typeof PLACES = 'Notes'): Scene => (close, name) => (
  <div data-template-scene>
    <FullScreen {...PLACES[title]} title={title} onBack={close} onSettings={noop}>
      <ScreenMark name={name} />
      {inner}
    </FullScreen>
  </div>
);
const sheet = (inner: ReactNode): Scene => (close, name) => <Sheet screen={name} onClose={close}>{inner}</Sheet>;
const panel = (inner: ReactNode) => sheet(<PopupSurface>{inner}</PopupSurface>);
const card = (inner: ReactNode) => <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>{inner}</div>;
const words = (text: string) => <p className="text-xs text-fg-2 leading-relaxed">{text}</p>;

const SCENES: Record<string, Scene> = {
  'template/one-job-popup': (close) => <RenamePagePopup name="Trip budget" onSave={close} onClose={close} />,
  'template/one-job-popup-delete': (close) => <DeletePagePopup name="Trip budget" onDelete={close} onClose={close} />,
  'template/notice': sheet(<>
    <PopupSurface wide>
      <InfoNotice onRestart={noop} />
      <WarningNotice onShow={noop} />
      <ErrorNotice onRetry={noop} />
      <ErrorWithDetailsNotice details={RAW_ERROR} onRetry={noop} />
      <UnknownErrorNotice onReportBug={noop} onDiagnose={noop} />
    </PopupSurface>
    <PopupSurface>
      <section>
        <SectionLabel className="mb-2">Projects</SectionLabel>
        {card(<><SettingRow variant="item" title="Kitchen plans" description="Backed up yesterday." /><SettingRow variant="item" title="Trip to Lisbon" description="Documents › Lisbon" /><SlimNotice onFix={noop} /></>)}
      </section>
    </PopupSurface>
  </>),
  'component/failed-action': (close) => <ReviewEmailPopup failed details={RAW_ERROR} onSend={noop} onEdit={noop} onClose={close} />,
  'component/failed-action-download': panel(<>
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <div className="text-sm font-medium text-fg">Amber</div>
      {words('A calm, warm voice for reading long replies aloud.')}
      <DownloadAction failed details={RAW_ERROR} onDownload={noop} />
    </div>
  </>),
  'template/button-rows': sheet(<>
    <PopupSurface wide>
      {card(<ButtonBesideText onAction={noop} />)}
      {card(<>{words('YouCoded 1.4 is ready to install.')}<TwoButtons onMain={noop} onOther={noop} /></>)}
      {card(<>{words('“Weekly summary” writes a short summary of the week’s conversations.')}<ThreeButtons onSave={noop} onCancel={noop} onDelete={noop} /></>)}
      {card(<>{words('“For school” will be deleted. The plugins in it stay installed.')}<RedConfirm onConfirm={noop} onCancel={noop} /></>)}
      {card(<>{words('Google Drive was backed up 5 minutes ago.')}<FollowUpButton onAction={noop} /></>)}
    </PopupSurface>
    <PopupSurface>
      {card(<>{words('This chat will be called “Kitchen plans”.')}<StackedButtons onMain={noop} onOther={noop} /></>)}
      {card(<>{words('“Kitchen plans” leaves your project list. The folder and its files stay where they are.')}<StackedRedConfirm onConfirm={noop} onCancel={noop} /></>)}
      {card(<>{words('Fast mode gives faster replies from the same model. It costs extra money on top of your plan.')}<StackedCostsMoney onAccept={noop} onCancel={noop} /></>)}
    </PopupSurface>
  </>),
  'template/settings-group': panel(<RemindersGroup onTest={noop} />),
  'template/settings-group-plain-rows': panel(<RemindersPlainGroup onTest={noop} />),
  'template/multi-group-popup': (close) => <NewBackupPopup onCreate={close} onClose={close} />,
  'template/detail-page': (close) => <VoiceDetailPage onUse={noop} onRemove={noop} onShare={noop} onClose={close} />,
  'template/card-grid': inScreen(<div className="p-4 space-y-8"><VoiceGrid title="Installed" voices={VOICES} onOpen={noop} /><VoiceGrid title="More voices" voices={MORE} onOpen={noop} /></div>, 'Voices'),
  'template/card-grid-green-status': inScreen(<div className="p-4 space-y-8"><VoiceGrid title="Installed" voices={VOICES} onOpen={noop} statusTone="ok" /><VoiceGrid title="More voices" voices={MORE} onOpen={noop} statusTone="ok" /></div>, 'Voices'),
  'template/small-menu': panel(card(<div className="flex items-start gap-2 min-h-32"><span className="text-sm font-medium text-fg">Maya</span><StatusMenu /></div>)),
  'template/dropdown': panel(card(<div className="min-h-56"><LanguageDropdown /></div>)),
  'template/quick-picker': (close, name) => <><NotebookPicker notebooks={NOTEBOOKS} currentId="trip" onPick={close} onRemove={noop} onAdd={noop} onClose={close} /><Mark name={name} /></>,
  'template/pick-list-left-manage-row': sheet(<VoiceList onManage={noop} />),
  'template/first-time': inScreen(<FirstTimeCard onStart={noop} />),
  'template/nothing-picked': inScreen(<NothingPicked />),
  'template/loading': inScreen(<LoadingNotes />),
  'template/screen-error': inScreen(<NotesScreenError details={RAW_ERROR} onRetry={noop} />),
  'template/empty-list': inScreen(<div className="p-4"><EmptyNotesList onStart={noop} /></div>),
  'template/chips-pills-tags': inScreen(
    <div className="w-full max-w-4xl mx-auto p-4 space-y-4">
      <SearchWithFilters />
      <div className="grid sm:grid-cols-2 gap-3">
        <ProjectCard name="Kitchen plans" status="Synced" tone="ok" facts={['9 files', '4 chats', 'Changed today']} tags={[{ label: 'home', color: 'tag-green' }, { label: 'urgent', color: 'tag-red' }]} onOpen={noop} />
        <ProjectCard name="Thesis" status="Sync problem" tone="danger" facts={['212 files', '31 chats', 'Changed yesterday', 'Shared with Theo']} tags={[{ label: 'school', color: 'tag-blue' }]} onOpen={noop} />
        <ProjectCard name="Trip to Lisbon" status="Folder missing" tone="warning" facts={['14 files', '2 chats']} tags={[{ label: 'travel', color: 'tag-purple' }]} onOpen={noop} />
        <ProjectCard name="Recipes" status="Not synced" tone="neutral" facts={['58 files', '1 chat']} tags={[{ label: 'home', color: 'tag-green' }]} onOpen={noop} />
      </div>
    </div>, 'Projects'),
  'template/side-panel': (close, name) => <ChatFrame screen={name} onClose={close} panel={<RemindersPanel onAdd={noop} onOpen={noop} onClose={close} />} />,
  'template/full-screen': inScreen(<div className="p-4 space-y-8"><VoiceGrid title="Installed" voices={VOICES} onOpen={noop} /></div>, 'Voices'),
  'dont/one-job-popup': (close) => <DontOneJobPopup onClose={close} />,
  'dont/notice': panel(<DontNotice />),
  'dont/failed-action': (close) => <DontFailedAction onClose={close} />,
  'dont/button-rows': panel(<DontButtonRows />),
  'dont/settings-group': panel(<DontSettingsGroup />),
  'dont/multi-group-popup': (close) => <DontMultiGroupPopup onClose={close} />,
  'dont/detail-page': (close) => <DontDetailPage onClose={close} />,
  'dont/card-grid': inScreen(<div className="p-4"><DontCardGrid voices={VOICES} /></div>, 'Voices'),
  'dont/menus-and-lists': sheet(<DontMenusAndLists />),
  'dont/empty-loading-error': inScreen(<DontScreenError />),
  'dont/chips-pills-tags': inScreen(<div className="w-full max-w-4xl mx-auto p-4"><DontSearchWithFilters /></div>, 'Projects'),
  'dont/side-panel-and-full-screen': (close) => <PopupOverChat onClose={close} />,
};

/** Escape takes the popup away and leaves the chat. */
function PopupOverChat({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(true);
  return <><ChatFrame onClose={onClose} />{open && <DontPopupFromTopBar onClose={() => setOpen(false)} />}</>;
}

const Mark = ({ name }: { name: string }) => <ScreenMark name={name} />;

export default function TemplateScreens() {
  const [name, setName] = useState<string | null>(null);
  const [store] = useState(() => createArtifactStore());
  useScreenOpen('template', (sub) => { if (sub) setName(`template/${sub}`); }, TEMPLATE_NAMES);
  useScreenOpen('component', (sub) => { if (sub) setName(`component/${sub}`); }, COMPONENT_NAMES);
  useScreenOpen('dont', (sub) => { if (sub) setName(`dont/${sub}`); }, DONT_NAMES);
  if (!name) return null;
  return (
    <EscCloseProvider><ArtifactProvider store={store}><GameProvider>
      {SCENES[name]?.(() => setName(null), name)}
    </GameProvider></ArtifactProvider></EscCloseProvider>
  );
}
