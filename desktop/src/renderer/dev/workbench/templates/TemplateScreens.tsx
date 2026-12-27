// Every template and component on this list, opened by its picture name (`shoot 'template/*'`), and the
// mistakes in donts/ (`shoot 'dont/*'`). Photo-only build (index.tsx).
import './decided-looks.css';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useScreenOpen, ScreenMark } from '../../../shoot-mode';
import { EscCloseProvider } from '../../../hooks/use-esc-close';
import { ArtifactProvider, createArtifactStore } from '../../../state/ArtifactContext';
import { GameProvider } from '../../../state/game-context';
import { CARD_LEVEL_1, CARD_LEVEL_2, OneJobLabel, SectionLabel, SettingRow, TextInput } from '../../../components/ui';
import { MicIcon, NoteIcon } from '../../../components/Icons';
import { FolderIcon } from '../../../components/project-view/icons';
import { ChatFrame, OverChat, PopupSurface, Sheet } from './frames';
import { COMPONENT_NAMES, DONT_NAMES, TEMPLATE_NAMES } from './names';
import { DeletePagePopup, RenamePagePopup } from './one-job-popup';
import { ErrorNotice, ErrorWithDetailsNotice, InfoNotice, SlimNotice, UnknownErrorNotice, WarningNotice } from './notice';
import { DownloadAction, ReviewEmailPopup } from './failed-action';
import { FollowUpButton, OneButton, RedConfirm, StackedButtons, StackedCostsMoney, StackedRedConfirm, ThreeButtons, TwoButtons } from './button-rows';
import { RemindersGroup } from './settings-group';
import { NewBackupPopup } from './multi-group-popup';
import { VoiceDetailPage } from './detail-page';
import { VoiceGrid, type Voice } from './card-grid';
import { LanguageDropdown, NotebookField, NotebookPicker, StatusMenu, type Notebook } from './menus-and-lists';
import { EmptyNotesList, FirstTimeCard, LoadingNotes, NotesScreenError, NotesList, NothingPicked } from './empty-loading-error';
import { ProjectCard, SearchableProjects, type Project } from './chips-pills-tags';
import { RemindersPanel } from './side-panel';
import { FullScreen } from './full-screen';
import { DownloadsChip } from './status-chip-popup';
import { MoveConversations, ProfileForm } from './form-controls';
import { DownloadCard, SavedToast } from './progress-and-hints';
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
const MANY_NOTEBOOKS = [
  ...NOTEBOOKS,
  { id: 'recipes', name: 'Recipes', description: 'Things to cook again', notes: 22 },
  { id: 'gifts', name: 'Gift ideas', description: 'For birthdays and holidays', notes: 6 },
];
const PROJECTS: Project[] = [
  { name: 'Kitchen plans', status: 'Synced', tone: 'ok', facts: ['9 files', '4 chats', 'Changed today'], tags: [{ label: 'home', color: 'tag-green' }, { label: 'urgent', color: 'tag-red' }] },
  { name: 'Garden', status: 'Sync problem', tone: 'danger', facts: ['212 files', '31 chats', 'Changed yesterday', 'Shared with Theo'], tags: [{ label: 'home', color: 'tag-green' }] },
  { name: 'House photos', status: 'Folder missing', tone: 'warning', facts: ['814 files', '2 chats'], tags: [{ label: 'home', color: 'tag-green' }, { label: 'family', color: 'tag-purple' }] },
  { name: 'Recipes', status: 'Not synced', tone: 'neutral', facts: ['58 files', '1 chat'], tags: [{ label: 'home', color: 'tag-green' }] },
  { name: 'Thesis', status: 'Synced', tone: 'ok', facts: ['96 files', '12 chats'], tags: [{ label: 'school', color: 'tag-blue' }] },
  { name: 'Trip to Lisbon', status: 'Synced', tone: 'ok', facts: ['14 files', '2 chats'], tags: [{ label: 'travel', color: 'tag-purple' }] },
];
const NOTES = ['Meeting on Tuesday', 'Packing list', 'Gift ideas', 'Paint colors', 'Books to read'];
const DOWNLOADS = [{ name: 'Amber', doneMb: 48, totalMb: 82 }, { name: 'Juniper', doneMb: 12, totalMb: 96 }];
const RAW_ERROR = 'connect ETIMEDOUT 203.0.113.7:587';

/** The list above the empty one. */
function NoteCards() {
  const notes = [['Meeting on Tuesday', 'Changed today'], ['Packing list', 'Changed yesterday'], ['Paint colors', 'Changed on Monday']];
  return (
    <section>
      <h2 className="text-base font-medium text-fg px-1 mb-2">Your notes</h2>
      <div className="grid sm:grid-cols-3 gap-3">
        {notes.map(([name, when]) => (
          <button key={name} type="button" className="layer-surface card-raised card-interactive p-4 text-left">
            <span className="block text-sm font-medium text-fg truncate">{name}</span>
            <span className="block text-xs text-fg-muted">{when}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

type Scene = (close: () => void, name: string) => ReactNode;

const PLACES = {
  Notes: { active: 'pages', icon: <NoteIcon /> },
  Voices: { active: 'pages', icon: <MicIcon /> },
  Projects: { active: 'projects', icon: <FolderIcon size={16} /> },
} as const;
/** A template inside the full screen, with the mark `shoot` looks for. */
const inScreen = (inner: ReactNode, title: keyof typeof PLACES = 'Notes', side?: ReactNode): Scene => (close, name) => (
  <div data-template-scene>
    <FullScreen {...PLACES[title]} title={title} side={side && <><ScreenMark name={name} />{side}</>} onBack={close} onSettings={noop}>
      {!side && <ScreenMark name={name} />}
      {inner}
    </FullScreen>
  </div>
);
const sheet = (inner: ReactNode): Scene => (close, name) => <Sheet screen={name} onClose={close}>{inner}</Sheet>;
const panel = (inner: ReactNode) => sheet(<PopupSurface>{inner}</PopupSurface>);
const overChat = (popup: (close: () => void) => ReactNode): Scene => () => <OverChat popup={popup} />;
const jumpPopup = (notebooks: Notebook[]): Scene => (_close, name) => <><OverChat popup={(close) => <NotebookPicker notebooks={notebooks} currentId="trip" onPick={close} onRemove={noop} onAdd={noop} onClose={close} />} /><ScreenMark name={name} /></>;
const card = (inner: ReactNode) => <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>{inner}</div>;
const words = (text: string) => <p className="text-xs text-fg-2 leading-relaxed">{text}</p>;

const SCENES: Record<string, Scene> = {
  'template/one-job-popup': overChat((close) => <RenamePagePopup name="Trip budget" onSave={close} onClose={close} />),
  'template/one-job-popup-delete': overChat((close) => <DeletePagePopup name="Trip budget" onDelete={close} onClose={close} />),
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
        {card(<><SettingRow variant="item" title="Kitchen plans" description="Backed up yesterday." /><div className={`${CARD_LEVEL_2} px-3 py-2.5 space-y-2`}><SettingRow header variant="item" title="Trip to Lisbon" description="Documents › Lisbon" /><SlimNotice onFix={noop} /></div></>)}
      </section>
      <section>
        <SectionLabel className="mb-2">Backup</SectionLabel>
        {card(<ErrorWithDetailsNotice details={RAW_ERROR} onRetry={noop} />)}
      </section>
    </PopupSurface>
    <div className="w-full max-w-[1052px] max-sm:hidden"><ErrorWithDetailsNotice details={RAW_ERROR} onRetry={noop} /></div>
  </>),
  'component/failed-action': overChat((close) => <ReviewEmailPopup failed details={RAW_ERROR} onSend={noop} onEdit={noop} onClose={close} />),
  'component/failed-action-download': panel(<>
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      <div className="text-sm font-medium text-fg">Amber</div>
      {words('A calm, warm voice for reading long replies aloud.')}
      <DownloadAction failed details={RAW_ERROR} onDownload={noop} />
    </div>
  </>),
  'template/button-rows': sheet(<>
    <PopupSurface wide>
      {card(<OneButton onAction={noop} />)}
      {card(<TwoButtons onMain={noop} onOther={noop} />)}
      {card(<RedConfirm onConfirm={noop} onCancel={noop} />)}
      {card(<><div><OneJobLabel htmlFor="chip-name">Chip name</OneJobLabel><TextInput id="chip-name" defaultValue="Weekly summary" className="w-full" /></div><ThreeButtons onSave={noop} onCancel={noop} onDelete={noop} /></>)}
      {card(<>{words('Your files were backed up to Google Drive 5 minutes ago.')}<FollowUpButton onAction={noop} /></>)}
    </PopupSurface>
    <PopupSurface>
      {card(<>{words('This conversation will be called “Kitchen plans”.')}<StackedButtons onMain={noop} onOther={noop} /></>)}
      {card(<>{words('“Kitchen plans” leaves your project list. The folder and its files stay where they are.')}<StackedRedConfirm onConfirm={noop} onCancel={noop} /></>)}
      {card(<>{words('Fast mode gives faster replies from the same model. It costs extra money on top of your plan.')}<StackedCostsMoney onAccept={noop} onCancel={noop} /></>)}
    </PopupSurface>
  </>),
  'template/settings-group': panel(<RemindersGroup onTest={noop} />),
  'template/multi-group-popup': overChat((close) => <NewBackupPopup onCreate={close} onClose={close} />),
  'template/detail-page': overChat((close) => <VoiceDetailPage onUse={noop} onRemove={noop} onShare={noop} onClose={close} />),
  'template/card-grid': inScreen(<div className="p-4 space-y-8"><VoiceGrid title="On this computer" voices={VOICES} onOpen={noop} /><VoiceGrid title="More voices" voices={MORE} onOpen={noop} /></div>, 'Voices'),
  'template/small-menu': panel(card(<div className="flex items-start gap-2 min-h-32"><span className="flex-1 text-sm font-medium text-fg">Maya</span><StatusMenu /></div>)),
  'template/dropdown': panel(card(<div className="min-h-56"><LanguageDropdown /></div>)),
  'template/search-list': panel(card(<div className="min-h-96"><PickedNotebook /></div>)),
  'template/quick-picker': jumpPopup(NOTEBOOKS),
  'template/quick-picker-search': jumpPopup(MANY_NOTEBOOKS),
  'template/first-time': inScreen(<FirstTimeCard title="Keep your notes in one place" text="Write notes here, or ask the assistant to save one from any conversation." action="Write a note" onStart={noop} />),
  'template/nothing-picked': inScreen(<NothingPicked />, 'Notes', <NotesList notes={NOTES} onPick={noop} />),
  'template/loading': inScreen(<LoadingNotes />),
  'template/screen-error': inScreen(<NotesScreenError details={RAW_ERROR} onRetry={noop} />),
  'template/empty-list': inScreen(<div className="p-4 space-y-8"><NoteCards /><EmptyNotesList onStart={noop} /></div>),
  'template/chips-pills-tags': inScreen(<div className="w-full max-w-4xl mx-auto p-4"><SearchableProjects projects={PROJECTS} filters={['home', 'school', 'travel']} startWith="home" onOpen={noop} /></div>, 'Projects'),
  'template/side-panel': (close, name) => <ChatFrame screen={name} panel={<RemindersPanel onAdd={noop} onOpen={noop} onClose={close} />} />,
  'template/side-panel-button': (_close, name) => <><ChatFrame onReminders={noop} /><ScreenMark name={name} /></>,
  'template/status-chip-popup': (_close, name) => <><ChatFrame chip={<DownloadsChip downloads={DOWNLOADS} />} /><ScreenMark name={name} /></>,
  'template/full-screen': inScreen(<div className="p-4 grid sm:grid-cols-2 lg:grid-cols-3 gap-3">{PROJECTS.map((p) => <ProjectCard key={p.name} project={p} onOpen={noop} />)}</div>, 'Projects'),
  'component/form-controls': panel(<><section><SectionLabel className="mb-2">Your profile</SectionLabel><ProfileForm handle="maya" onSaveHandle={noop} /></section><section className="pb-28"><SectionLabel className="mb-2">Move conversations</SectionLabel><MoveConversations names={['Trip to Lisbon', 'Kitchen plans']} /></section></>),
  'component/progress-and-hints': sheet(<><PopupSurface><section><SectionLabel className="mb-2">Voice</SectionLabel><DownloadCard onDelete={noop} /></section></PopupSurface><LastingToast /></>),
  'dont/one-job-popup': overChat((close) => <DontOneJobPopup onClose={close} />),
  'dont/notice': panel(<DontNotice />),
  'dont/failed-action': overChat((close) => <DontFailedAction onClose={close} />),
  'dont/button-rows': panel(<DontButtonRows />),
  'dont/settings-group': panel(<DontSettingsGroup />),
  'dont/multi-group-popup': overChat((close) => <DontMultiGroupPopup onClose={close} />),
  'dont/detail-page': overChat((close) => <DontDetailPage onClose={close} />),
  'dont/card-grid': inScreen(<div className="p-4"><DontCardGrid voices={VOICES} /></div>, 'Voices'),
  'dont/menus-and-lists': sheet(<DontMenusAndLists />),
  'dont/empty-loading-error': inScreen(<DontScreenError />),
  'dont/chips-pills-tags': inScreen(<div className="w-full max-w-4xl mx-auto p-4"><DontSearchWithFilters /></div>, 'Projects'),
  'dont/side-panel-and-full-screen': () => <PopupFromTopBar />,
};

function PopupFromTopBar() {
  const [open, setOpen] = useState(true);
  return <><ChatFrame reminders />{open && <DontPopupFromTopBar onClose={() => setOpen(false)} />}</>;
}

function PickedNotebook() {
  const [id, setId] = useState<string | null>('kitchen');
  return <NotebookField notebooks={MANY_NOTEBOOKS} value={id} onChange={setId} onManage={noop} />;
}

/** Comes back each time it goes, so the picture always has it. */
function LastingToast() {
  const [n, setN] = useState(0);
  return <SavedToast key={n} onDismiss={() => setN(n + 1)} />;
}

export default function TemplateScreens() {
  const [shown, setShown] = useState<{ name: string; n: number } | null>(null);
  // A new number each time, so opening the same name again starts it afresh.
  const setName = (name: string | null) => setShown((was) => (name ? { name, n: (was?.n ?? 0) + 1 } : null));
  const [store] = useState(() => createArtifactStore());
  useScreenOpen('template', (sub) => { if (sub) setName(`template/${sub}`); }, TEMPLATE_NAMES);
  useScreenOpen('component', (sub) => { if (sub) setName(`component/${sub}`); }, COMPONENT_NAMES);
  useScreenOpen('dont', (sub) => { if (sub) setName(`dont/${sub}`); }, DONT_NAMES);
  // On the body, because popups and dropdowns are drawn outside the template.
  const showing = !!shown;
  useEffect(() => { document.body.toggleAttribute('data-decided-looks', showing); }, [showing]);
  if (!shown) return null;
  const { name, n } = shown;
  return (
    <EscCloseProvider><ArtifactProvider store={store}><GameProvider>
      <Fragment key={n}>{SCENES[name]?.(() => setName(null), name)}</Fragment>
    </GameProvider></ArtifactProvider></EscCloseProvider>
  );
}
