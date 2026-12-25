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
export const STOPPED: (InboxItem & { job: string })[] = [
  { id: 's1', job: 'Get the monthly budget report', kind: 'stopped', chat: 'Monthly report', project: 'Budget', waited: '20 min', status: 'Stopped', tone: 'warning',
    ask: 'The connection dropped partway through.', actions: [{ label: 'Continue' }] },
  { id: 's2', job: 'Find photos faster', kind: 'stopped', chat: 'Faster photo search', project: 'Photo sorter', waited: '1 hr', status: 'Stopped', tone: 'warning',
    ask: 'Your plan reached its limit. It resets at 3:00 PM.', actions: [{ label: 'Continue at 3:00 PM' }] },
  { id: 's3', job: 'Remind members to water their plants', kind: 'stopped', chat: 'Plant reminders', project: 'Garden planner', waited: '9 hr', status: 'Stopped', tone: 'warning',
    ask: 'YouCoded closed while this chat was working.', actions: [{ label: 'Continue' }] },
  { id: 's4', job: 'Bring in recipes from the old site', kind: 'stopped', chat: 'Recipe import', project: 'Cookbook', waited: '15 min', status: 'May be stuck', tone: 'warning',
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
  archived: [{ what: 'Make a seed list members can print', when: 'December 21' }, { what: 'Put the garden map on the website', when: 'December 3' }],
};

/** A card written for someone who remembers nothing (Destin, manager-chat E-1: "literally no context … on vacation for 5 weeks").
 *  Every field is required on purpose: a chat could not put a card here with one missing. */
export interface ColdCard {
  id: string; kind: InboxKind; status: string; tone: PillTone;
  /** The bigger job, in the words the person used when they asked for it. Leads the card: a chat's own name means nothing later. */
  job: string; project: string; step: string;
  ask: string;
  started: string; now: string; about: string;
  /** Each choice and what follows from it. Suggested one first. */
  choices: { label: string; leads: string; }[];
  effort: string; holding: string; undo: string; waited: string;
  typed?: true;
}
export const COLD: ColdCard[] = [
  { id: 'c1', kind: 'question', status: 'Question', tone: 'danger', job: 'Let people sign up online', project: 'Garden planner', step: 'Step 4 of 5', waited: '12 min',
    ask: 'Should new members have to give a phone number?',
    started: 'On November 14 you asked for a way to join the garden club without calling you.',
    now: 'The sign-up page is built and works. It asks for a name and an email. Nobody can see it yet.',
    about: 'You used to call people when a plot opened up. The page can collect numbers for that, or you can email instead.',
    choices: [{ label: 'Leave it out', leads: 'More people finish signing up. You email them when a plot opens.' }, { label: 'Ask for it', leads: 'You can call people. Some will give up on the form.' }],
    effort: 'Quick, about 1 minute', holding: 'Opening sign-ups', undo: 'Easy to change later', typed: true },
  { id: 'c2', kind: 'permission', status: 'Permission', tone: 'danger', job: 'Free up space on your laptop', project: 'Photo sorter', step: 'Step 2 of 3', waited: '35 min',
    ask: 'Can it delete 214 duplicate photos?',
    started: 'On December 2 you said your laptop was almost full.', now: 'It found 214 photos that exist twice. Deleting the copies frees 3 GB.', about: 'One of each photo stays.',
    choices: [{ label: 'Delete them', leads: 'The copies are gone for good.' }, { label: "Don't allow", leads: 'Nothing is deleted.' }],
    effort: 'Quick, about 1 minute', holding: 'Freeing up space', undo: "Can't be undone" },
  { id: 'c3', kind: 'question', status: 'Question', tone: 'danger', job: 'Let people sign up online', project: 'Garden planner', step: 'Step 5 of 5', waited: '2 hr',
    ask: 'What should the welcome email say?',
    started: '', now: '', about: '', choices: [], effort: 'Needs thought, about 10 minutes', holding: 'Nothing yet', undo: 'Easy to change later' },
  { id: 'c4', kind: 'finished', status: 'Finished', tone: 'ok', job: 'Send the December newsletter', project: 'Newsletter', step: 'Step 3 of 3', waited: '3 hr',
    ask: 'The newsletter is ready for you to read.',
    started: '', now: '', about: '', choices: [], effort: 'About 5 minutes', holding: 'Sending it', undo: 'Easy to change until sent' },
];
