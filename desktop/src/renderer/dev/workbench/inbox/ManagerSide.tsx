// DRAWN, NOT BUILT: the manager and its notes beside the Inbox, and the catch-up after days away. Only the practice
// app registers these (register.ts); nothing here is in the app.
import { useState, type CSSProperties, type ReactNode } from 'react';
import { Button, SegmentedTabs, SegmentedTabLabel, Tooltip } from '../../../components/ui';
import { ChatIcon, ReloadIcon } from '../../../components/Icons';
import { AskFacts, AskFrame } from '../../../components/ask-card/AskCard';
import { KindIcon } from '../../../components/ask-card/glyphs';
import { PageChatPane } from '../../../components/pages/PageChatPane';
import { Card, WayOn } from '../../../components/inbox/InboxParts';
import type { InboxChats, ManagerProps } from '../../../components/inbox/inbox-extras';
import { INBOX_PAGE_SUMMARY } from '../../../../shared/pages-types';
import { InboxNotes } from './InboxNotes';
import { inboxState, inboxTab } from './drawing';
import './inbox-manager.css';

const Reset = () => (
  <Tooltip text="Start the manager fresh, from its notes and your chats" placement="bottom">
    <Button variant="ghost" size="sm"><ReloadIcon className="w-3.5 h-3.5" />Reset</Button>
  </Tooltip>
);

/** The manager's chat is the seeded practice conversation (`?seed=bubbles-manager-…`). */
const chat = (sessions: InboxChats | undefined, place: { header: ReactNode; className: string; style?: CSSProperties }) => (
  <PageChatPane page={INBOX_PAGE_SUMMARY} sessionId="wb-1" chat={sessions?.find((s) => s.id === 'wb-1')} sessionName="Manager"
    status="ready" error={null} chats={[]} onListChats={() => {}} onOpenChat={() => {}} onNewChat={async () => {}} onRetry={() => {}}
    onHide={() => {}} placeholder="Message the manager..." {...place} />
);

/** The manager and its notes, one tab each. `onClose` where it opens over the list. */
export function ManagerSide({ sessions, onClose }: ManagerProps) {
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
  if (tab === 'manager') return chat(sessions, { header, className: 'absolute inset-x-0 bottom-0 top-2 inbox-chat' });
  return <div className="absolute inset-x-0 bottom-0 top-2 flex flex-col"><div className="inbox-side-header">{header}</div><div className="scroll-mask overflow-y-auto inbox-notes-scroll"><InboxNotes more={inboxTab() === 'notes-more'} /></div></div>;
}

export function CatchUp() {
  if (inboxState() !== 'away') return null;
  return (
    <div className="pb-4">
      <Card>
        <AskFrame icon="clock" title="You were last here 5 weeks ago">
          <AskFacts rows={[
            { name: 'Finished', value: 'Seed list members can print\nGarden map on the website\nOctober budget report' },
            { name: 'Waiting', value: '4 things, about 17 minutes in all. Nothing went wrong.' },
          ]} />
          <WayOn words="Online sign-ups can open as soon as you answer two questions."><Button>Start with sign-ups</Button></WayOn>
        </AskFrame>
      </Card>
    </div>
  );
}
