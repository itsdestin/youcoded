// DRAWN, NOT BUILT: made-up chats for the Inbox design round (youcoded-dev
// docs/active/design/2026-12-21-manager-chat/). Nothing here is real and no button acts.
// The page is listed only by the practice app (mock-shim.ts, `?inbox=`), never by the app itself.
import type { PillTone } from '../ui/Pill';
import type { PageSummary } from '../../../shared/pages-types';

export const INBOX_PAGE_ID = 'builtin:inbox';
// Pinned: the design proposes it comes pinned (Destin, manager-chat D-2 note: "maybe come pre-pinned?").
export const INBOX_PAGE_SUMMARY: PageSummary = {
  id: INBOX_PAGE_ID, name: 'Inbox', description: 'Chats that need you.', icon: 'inbox',
  home: { kind: 'builtin' }, pinned: true, updatedAt: '2026-12-22T00:00:00Z', htmlStamp: 0,
};

export type InboxKind = 'question' | 'permission' | 'stopped' | 'finished';
export interface InboxItem {
  id: string; kind: InboxKind; chat: string; project: string; waited: string; status: string; tone: PillTone;
  /** The chat's own words, or for a stopped chat what the app saw. */
  ask: string; background?: string; suggests?: string;
  /** Main action last. */
  actions: { label: string; danger?: true }[];
  /** A question also takes the person's own words. */
  typed?: true;
}

export const NEEDS_YOU: InboxItem[] = [
  { id: 'signup', kind: 'question', chat: 'Sign-up page', project: 'Garden planner', waited: '12 min', status: 'Question', tone: 'danger',
    ask: 'Should the sign-up page ask for a phone number?', background: 'The page is built. Only this question is holding it up.',
    suggests: 'Leave it out. Fewer boxes means more people finish signing up.', actions: [{ label: 'Ask for it' }, { label: 'Leave it out' }], typed: true },
  { id: 'photos', kind: 'permission', chat: 'Tidy photo library', project: 'Photo sorter', waited: '35 min', status: 'Permission', tone: 'danger',
    ask: 'Delete 214 duplicate photos?', background: 'Each one has an identical copy that stays.', actions: [{ label: "Don't allow" }, { label: 'Delete them', danger: true }] },
  { id: 'report', kind: 'stopped', chat: 'Monthly report', project: 'Budget', waited: '20 min', status: 'Stopped', tone: 'warning',
    ask: 'The connection dropped partway through.', background: 'It was adding up November. The work so far is saved.', actions: [{ label: 'Continue' }] },
  { id: 'issue', kind: 'finished', chat: 'December issue', project: 'Newsletter', waited: '3 hr', status: 'Finished', tone: 'ok',
    ask: 'The December issue is ready to read.', background: 'A tester tried the 6 things you asked for. All 6 worked.', actions: [{ label: 'Clear' }, { label: 'See it' }] },
];

/** One for each way a chat stops (manager-chat: "when would this actually be encountered?"). */
export const STOPPED: InboxItem[] = [
  { id: 's1', kind: 'stopped', chat: 'Monthly report', project: 'Budget', waited: '20 min', status: 'Stopped', tone: 'warning',
    ask: 'The connection dropped partway through.', actions: [{ label: 'Continue' }] },
  { id: 's2', kind: 'stopped', chat: 'Faster photo search', project: 'Photo sorter', waited: '1 hr', status: 'Stopped', tone: 'warning',
    ask: 'Your plan reached its limit. It resets at 3:00 PM.', actions: [{ label: 'Continue at 3:00 PM' }] },
  { id: 's3', kind: 'stopped', chat: 'Plant reminders', project: 'Garden planner', waited: '9 hr', status: 'Stopped', tone: 'warning',
    ask: 'YouCoded closed while this chat was working.', actions: [{ label: 'Continue' }] },
  { id: 's4', kind: 'stopped', chat: 'Recipe import', project: 'Cookbook', waited: '15 min', status: 'May be stuck', tone: 'warning',
    ask: 'Nothing has happened for 15 minutes.', actions: [{ label: 'Stop it' }] },
];

export const WORKING = [
  { chat: 'Faster photo search', project: 'Photo sorter', doing: 'Testing the new search' },
  { chat: 'Plant reminders', project: 'Garden planner', doing: 'Building the calendar' },
  { chat: 'Recipe import', project: 'Cookbook', doing: 'Reading 40 recipes' },
];

/** What the Garden planner manager remembers. */
export const NOTES = {
  project: 'Garden planner', updated: 'Updated 12 min ago',
  goals: ['Open sign-ups before February', 'Plant reminders on phones'],
  chats: [{ name: 'Sign-up page', note: 'Built. Waiting for your answer about phone numbers.' }, { name: 'Plant reminders', note: 'Building the calendar.' }],
  likes: ['Designs come to you before building', 'Short sign-up forms', 'Nothing goes public without your yes'],
  did: [{ when: 'Today, 9:10', what: 'Started Plant reminders' }, { when: 'Yesterday, 16:40', what: 'Closed Seed list, finished' }],
};
