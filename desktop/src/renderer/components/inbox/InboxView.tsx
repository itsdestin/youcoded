// The Inbox page, DRAWN, NOT BUILT: nothing it shows is real (inbox-drawing.ts).
import { useState, type CSSProperties, type ReactNode } from 'react';
import { Button, Pill, SegmentedTabs, SegmentedTabLabel, Select, Tooltip } from '../ui';
import { ChatIcon, ReloadIcon, ThemeMascot, WelcomeAppIcon } from '../Icons';
import { AskFacts, AskFrame } from '../ask-card/AskCard';
import { KindIcon } from '../ask-card/glyphs';
import { PageGlyph } from '../pages/page-icons';
import { ScreenMark } from '../../shoot-mode';
import { ClosedCard, OpenCard, SnoozedRows, StoppedCard, WorkingRows } from './InboxCards';
import { InboxNotes } from './InboxNotes';
import { Card, Group, WayOn } from './InboxParts';
import { STOPPED, inboxLayout, inboxState, inboxTab, managerLine, needsYou, snoozed, working, type InboxState } from './inbox-drawing';

/** The manager's chat, drawn by the page host, which owns the conversation. */
export type DrawManager = (place: { header: ReactNode; className: string; style?: CSSProperties }) => ReactNode;

const PROJECTS = ['All projects', 'Garden planner', 'Photo sorter', 'Newsletter', 'Budget', 'Cookbook'];
function ProjectMenu() {
  const [project, setProject] = useState(PROJECTS[0]);
  return <Select className="inbox-projects" aria-label="Project" value={project} onChange={setProject} options={PROJECTS.map((p) => ({ value: p, label: p }))} />;
}
const waiting = (state: InboxState) => (state === 'stopped' ? STOPPED.length : needsYou(state).length);

function CatchUp({ onStart }: { onStart: () => void }) {
  return (
    <Card>
      <AskFrame icon="clock" title="You were last here 5 weeks ago">
        <AskFacts rows={[
          { name: 'Finished', value: 'Seed list members can print\nGarden map on the website\nOctober budget report' },
          { name: 'Waiting', value: '4 things, about 17 minutes in all. Nothing went wrong.' },
        ]} />
        <WayOn words="Online sign-ups can open as soon as you answer two questions."><Button onClick={onStart}>Start with sign-ups</Button></WayOn>
      </AskFrame>
    </Card>
  );
}

function AllClear() {
  return (
    <div className="inbox-clear">
      <ThemeMascot small={false} variant="welcome" fallback={WelcomeAppIcon} className="w-20 h-20 text-fg" />
      <p className="pt-3 text-base font-semibold text-fg">Nothing needs you</p>
      <p className="pt-1 text-sm text-fg-2">The next question or finished job shows up here.</p>
    </div>
  );
}

function InboxList() {
  const state = inboxState();
  const items = needsYou(state);
  const [open, setOpen] = useState(state === 'away' ? '' : state === 'photos' || state === 'budget' ? state : items[0]?.id);
  const jobs = [...new Set(items.map((i) => i.job))];
  const busy = working(state);
  const later = snoozed(state);
  return (
    <div className="flex flex-col gap-4">
      {state === 'away' && <CatchUp onStart={() => setOpen(items[0].id)} />}
      {state === 'clear' && <AllClear />}
      {state === 'stopped' && STOPPED.map((s) => <Group key={s.id} label={s.job}><StoppedCard item={s} /></Group>)}
      {jobs.map((job) => {
        const cards = items.filter((i) => i.job === job);
        return (
          <Group key={job} label={job}>
            {cards.map((c) => (c.id === open ? <OpenCard key={c.id} item={c} reveal={c.id !== items[0].id} snoozing={state === 'snooze'} /> : <ClosedCard key={c.id} item={c} onOpen={() => setOpen(c.id)} />))}
          </Group>
        );
      })}
      {busy.length > 0 && <Group label="Working"><WorkingRows rows={busy} /></Group>}
      {later.length > 0 && <Group label="Snoozed"><SnoozedRows rows={later} /></Group>}
    </div>
  );
}

const Reset = () => (
  <Tooltip text="Start the manager fresh, from its notes and your chats" placement="bottom">
    <Button variant="ghost" size="sm"><ReloadIcon className="w-3.5 h-3.5" />Reset</Button>
  </Tooltip>
);
const Notes = () => <div className="scroll-mask overflow-y-auto inbox-notes-scroll"><InboxNotes more={inboxTab() === 'notes-more'} /></div>;

/** The manager and its notes, one tab each. `onClose` where it opens over the list. */
export function InboxSide({ manager, onClose }: { manager: DrawManager; onClose?: () => void }) {
  const [tab, setTab] = useState(() => (inboxTab()?.startsWith('notes') ? 'notes' : 'manager'));
  const header = (
    <>
      <SegmentedTabs variant="pill" className="shrink-0" aria-label="Manager" value={tab} onChange={setTab} tabs={[
        { id: 'manager', label: <SegmentedTabLabel icon={<ChatIcon className="w-4 h-4" />} text="Manager" count={null} active={tab === 'manager'} /> },
        { id: 'notes', label: <SegmentedTabLabel icon={<KindIcon name="list" className="w-4 h-4" />} text="Notes" count={null} active={tab === 'notes'} /> },
      ]} />
      <span className="flex-1" />
      {tab === 'manager' && <Reset />}
      {onClose && <Button variant="ghost" size="icon" aria-label="Back to the list" onClick={onClose}><KindIcon name="down" className="w-4 h-4" /></Button>}
    </>
  );
  if (tab === 'manager') return manager({ header, className: 'absolute inset-x-0 bottom-0 top-2 inbox-chat' });
  return <div className="absolute inset-x-0 bottom-0 top-2 flex flex-col"><div className="inbox-side-header">{header}</div><Notes /></div>;
}

export function InboxView({ manager, narrow }: { manager: DrawManager; narrow: boolean }) {
  return (
    <div className="inbox absolute inset-0 flex flex-col">
      <ScreenMark name="inbox" />
      {inboxLayout() === 'a' ? <ListBesideManager manager={manager} narrow={narrow} /> : <ListOverBox manager={manager} />}
    </div>
  );
}

function ListBesideManager({ manager, narrow }: { manager: DrawManager; narrow: boolean }) {
  const [asking, setAsking] = useState(() => !!inboxTab());
  const n = waiting(inboxState());
  return (
    <>
      <div className="scroll-mask overflow-y-auto inbox-scroll">
        <div className="inbox-column">
          <div className="inbox-top"><ProjectMenu /><span className="flex-1" />{n > 0 && <Pill>{n} {inboxState() === 'stopped' ? 'stopped' : 'need you'}</Pill>}</div>
          <InboxList />
        </div>
      </div>
      {narrow && <div className="px-4 py-3"><Button size="footer" className="w-full text-sm" onClick={() => setAsking(true)}><ChatIcon className="w-4 h-4" />Ask the manager</Button></div>}
      {narrow && asking && <div className="absolute inset-0 z-20 bg-canvas"><InboxSide manager={manager} onClose={() => setAsking(false)} /></div>}
    </>
  );
}

function ListOverBox({ manager }: { manager: DrawManager }) {
  const [tab, setTab] = useState(() => (inboxTab()?.startsWith('notes') ? 'notes' : 'inbox'));
  const [open, setOpen] = useState(() => inboxTab() === 'manager');
  const n = waiting(inboxState());
  return (
    <>
      <div className="scroll-mask overflow-y-auto inbox-scroll">
        <div className="inbox-column inbox-column-one">
          <div className="inbox-top">
            <SegmentedTabs variant="pill" className="shrink-0" aria-label="Inbox" value={tab} onChange={setTab} tabs={[
              { id: 'inbox', label: <SegmentedTabLabel icon={<PageGlyph icon="inbox" className="w-4 h-4" />} text="Inbox" count={n || null} active={tab === 'inbox'} /> },
              { id: 'notes', label: <SegmentedTabLabel icon={<KindIcon name="list" className="w-4 h-4" />} text="Notes" count={null} active={tab === 'notes'} /> },
            ]} />
            <span className="flex-1" /><ProjectMenu />
          </div>
          {tab === 'inbox' ? <InboxList /> : <InboxNotes more={inboxTab() === 'notes-more'} />}
        </div>
      </div>
      <div className="inbox-box" data-open={open || undefined}>
        {manager({
          header: <>
            <button type="button" aria-expanded={open} className="inbox-box-title" onClick={() => setOpen(!open)}>
              <ChatIcon className="w-4 h-4 shrink-0 text-accent" /><span className="text-xs font-medium text-fg">Manager</span>
              {!open && <span className="min-w-0 truncate text-xs text-fg-2">{managerLine(inboxState())}</span>}
            </button>
            {open && <Reset />}
            <Button variant="ghost" size="icon" aria-label={open ? 'Close the manager' : 'Open the manager'} onClick={() => setOpen(!open)}><KindIcon name={open ? 'down' : 'up'} className="w-4 h-4" /></Button>
          </>,
          className: `inbox-chat inbox-box-pane bg-canvas ${open ? '' : 'inbox-box-shut'}`,
        })}
      </div>
    </>
  );
}
