// DRAWN, NOT BUILT: made-up chats behind the Inbox drawings. Only the practice app lists this page (dev/workbench/mock/pages.ts).
import type { ToolCallState } from '../../../shared/types';
import type { PageSummary } from '../../../shared/pages-types';
import type { Glyph } from '../ask-card/glyphs';

export const INBOX_PAGE_ID = 'builtin:inbox';
export const INBOX_PAGE_SUMMARY: PageSummary = {
  id: INBOX_PAGE_ID, name: 'Inbox', description: 'Chats that need you.', icon: 'inbox',
  home: { kind: 'builtin' }, pinned: true, updatedAt: '2026-12-22T00:00:00Z', htmlStamp: 0,
};

const param = (name: string) => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get(name));
/** `?inbox=`: `a` keeps the manager open beside the list, `c` puts its message box under one column. */
export const inboxLayout = (): 'a' | 'c' => (param('inbox') === 'c' ? 'c' : 'a');
/** `?inboxState=`: which moment is drawn. */
export type InboxState = 'main' | 'writing' | 'thin' | 'saved' | 'photos' | 'budget' | 'snooze' | 'stopped' | 'away' | 'clear';
export const inboxState = (): InboxState => (param('inboxState') as InboxState | null) ?? 'main';
/** `?inboxTab=`: `manager` opens the manager where it starts closed, `notes` and `notes-more` show its notes. */
export const inboxTab = () => param('inboxTab');

/** Everything a person needs who remembers nothing. `holds` and `takes` are shown only where the chat really said so. */
export interface Story { why: string; now: string; holds?: string; takes?: string }
interface Base { /** Its background is still being written. */ writing?: true; /** Asked before the app closed. */ saved?: true; id: string; job: string; project: string; chat: string; title: string; waited: string; story: Story }
interface Option { label: string; leads: string; suggested?: true }
export type NeedsYou =
  | (Base & { kind: 'question'; options: Option[] })
  | (Base & { kind: 'permission'; icon: Glyph; tool: ToolCallState })
  | (Base & { kind: 'finished'; action: string });

const SIGN_UPS = { job: 'Let people sign up online', project: 'Garden planner' };
const tool = (toolName: string, input: Record<string, unknown>): ToolCallState => ({ toolUseId: `inbox-${toolName}`, toolName, input, status: 'awaiting-approval' });

const PHONE: NeedsYou = {
  ...SIGN_UPS, id: 'phone', kind: 'question', chat: 'Sign-up page', waited: '12m',
  title: 'Should new members have to give a phone number?',
  story: {
    why: 'On November 14 you asked for a way to join the garden club without calling you.',
    now: 'The sign-up page works. It asks for a name and an email. Nobody else can see it yet.',
    holds: 'Opening sign-ups', takes: '1 minute. Easy to change later.',
  },
  options: [
    { label: 'Leave it out', leads: 'More people finish signing up. You email them when a plot opens.', suggested: true },
    { label: 'Ask for it', leads: 'You can call when a plot opens. Some people will give up on the form.' },
  ],
};
const WELCOME: NeedsYou = {
  ...SIGN_UPS, id: 'welcome', kind: 'question', chat: 'Welcome email', waited: '2h',
  title: 'What should the welcome email say?',
  story: {
    why: 'New members get an email as soon as they sign up online.',
    now: 'Two drafts are written. Both give the meeting days and where to find the shed key.',
    holds: 'Opening sign-ups', takes: '10 minutes. Easy to change later.',
  },
  options: [
    { label: 'Short and warm', leads: 'Four lines and a photo of the garden.', suggested: true },
    { label: 'Everything at once', leads: 'A full page, with the rules and a map of the plots.' },
  ],
};
const PHOTOS: NeedsYou = {
  id: 'photos', kind: 'permission', icon: 'terminal', job: 'Free up space on your laptop', project: 'Photo sorter', chat: 'Tidy photo library', waited: '35m',
  title: 'Delete 214 duplicate photos?',
  story: {
    why: 'On November 17 you said your laptop was almost full.',
    now: 'It moved 214 second copies into a folder named Duplicates. One of each photo stays in your library.',
    holds: 'Freeing up 3 GB', takes: "1 minute. Can't be undone.",
  },
  tool: tool('Bash', { command: 'rm -r ~/Pictures/Duplicates' }),
};
const ISSUE: NeedsYou = {
  id: 'issue', kind: 'finished', job: 'Send the December newsletter', project: 'Newsletter', chat: 'December issue', waited: '3h',
  title: 'The newsletter is ready for you to read', action: 'Read it',
  story: {
    why: 'On November 19 you asked for a December issue with the seed swap and the holiday hours.',
    now: 'It is written and laid out, with four photos. It goes to nobody until you say so.',
    holds: 'Sending it to 86 members', takes: '5 minutes. Easy to change until it is sent.',
  },
};
const BUDGET: NeedsYou = {
  id: 'budget', kind: 'permission', icon: 'pencil', job: 'Keep the household budget up to date', project: 'Budget', chat: 'Monthly report', waited: '4h',
  title: 'Change budget-2026.csv?',
  story: {
    why: "You asked for each month's spending to be added up from your bank statement.",
    now: 'It read the November statement. Three lines of the budget need the real amounts.',
    holds: 'The November report', takes: '1 minute. Easy to change back.',
  },
  tool: tool('Edit', {
    file_path: 'Documents/Budget/budget-2026.csv',
    old_string: 'November, Groceries, 400.00\nNovember, Garden supplies, 50.00\nNovember, Power, 90.00',
    new_string: 'November, Groceries, 438.15\nNovember, Garden supplies, 64.90\nNovember, Power, 91.20',
  }),
};

/** Back after five weeks: the same work, with everything that was still going on long since stopped to wait. */
const AWAY: NeedsYou[] = [{ ...PHONE, waited: '5w' }, { ...WELCOME, waited: '5w' }, { ...PHOTOS, waited: '5w' }, { ...ISSUE, waited: '4w' }];
export const needsYou = (state: InboxState): NeedsYou[] => (state === 'away' ? AWAY
  : state === 'writing' ? [{ ...PHONE, writing: true, waited: '1m' }, WELCOME, PHOTOS, ISSUE, BUDGET]
  : state === 'thin' ? [{ ...PHONE, story: { why: PHONE.story.why, now: PHONE.story.now } }, WELCOME, PHOTOS, ISSUE, BUDGET]
  : state === 'saved' ? [{ ...PHONE, saved: true, waited: '3d' }, { ...WELCOME, saved: true, waited: '3d' }]
  : state === 'clear' || state === 'stopped' ? [] : [PHONE, WELCOME, PHOTOS, ISSUE, BUDGET]);

/** What the manager last said, for where its conversation is folded away. */
export const managerLine = (state: InboxState): string => ({
  stopped: 'Four chats stopped, for four different reasons. Nothing was lost.',
  away: 'Welcome back. Three jobs finished, and four things need you.',
  clear: 'Done. That was the last thing waiting for you.',
}[state as string] ?? 'Five things, about 18 minutes in all.');

export interface Stopped { id: string; job: string; project: string; chat: string; title: string; status: string; detail: string; /** Its one way on: a press, or a time when it carries on by itself. */ action?: string; resumes?: string }
export const STOPPED: Stopped[] = [
  { id: 'drop', job: 'Keep the household budget up to date', project: 'Budget', chat: 'Monthly report', status: 'Stopped 50m ago', title: 'The connection dropped',
    detail: 'It tried twice to carry on by itself. The part of November it had added up is saved.', action: 'Try again' },
  { id: 'limit', job: 'Find photos faster', project: 'Photo sorter', chat: 'Faster photo search', status: 'Stopped 40m ago', title: 'Your Claude plan reached its limit',
    detail: 'It carries on by itself when your plan resets. There is nothing to do.', resumes: '10:00 AM' },
  { id: 'closed', job: 'Remind members to water their plants', project: 'Garden planner', chat: 'Plant reminders', status: 'Stopped 9h ago', title: 'YouCoded closed while it was working',
    detail: 'It was halfway through the watering calendar. The finished half is saved.', action: 'Continue' },
  { id: 'stuck', job: 'Bring in recipes from the old site', project: 'Cookbook', chat: 'Recipe import', status: 'Quiet for 45m', title: 'This chat may be stuck',
    detail: 'It had brought in 26 of 40 recipes when it went quiet. Those stay if you stop it.', action: 'Stop it' },
];

export interface Working { chat: string; project: string; doing: string; time: string }
const WORKING: Working[] = [
  { chat: 'Faster photo search', project: 'Photo sorter', doing: 'Testing the new search', time: '8m' },
  { chat: 'Plant reminders', project: 'Garden planner', doing: 'Building the watering calendar', time: '22m' },
  { chat: 'Recipe import', project: 'Cookbook', doing: 'Reading recipe 26 of 40', time: '35m' },
];
export const working = (state: InboxState): Working[] => (state === 'away' || state === 'stopped' || state === 'saved' ? []
  : state === 'clear' ? [{ chat: 'Sign-up page', project: 'Garden planner', doing: 'Finishing without a phone number box', time: '2m' }, { chat: 'Welcome email', project: 'Garden planner', doing: 'Putting in the short draft', time: '2m' }, ...WORKING] : WORKING);

export interface Snoozed { title: string; chat: string; project: string; back: string }
const SNOOZED: Snoozed[] = [{ title: 'Which photo goes on the club banner?', chat: 'Club banner', project: 'Garden planner', back: '4:30 PM' }];
export const snoozed = (state: InboxState): Snoozed[] => (state === 'away' || state === 'stopped' ? [] : SNOOZED);

/** What the manager keeps. `when` leads each dated line. */
export const NOTES = {
  goals: ['Open garden club sign-ups before February', 'Free up space on the laptop', 'Send a newsletter every month'],
  chats: [
    { name: 'Sign-up page', value: 'A way to join online. Waiting for your answer about phone numbers.' },
    { name: 'Welcome email', value: 'Greets each new member. Waiting for you to pick a draft.' },
    { name: 'Tidy photo library', value: 'Frees up space. Waiting for your yes to delete 214 second copies.' },
    { name: 'December issue', value: 'The club newsletter. Ready for you to read.' },
    { name: 'Monthly report', value: 'Adds up what you spend. Waiting to put in November.' },
  ],
  likes: [
    { name: 'Dec 12', value: 'Show designs before building them' },
    { name: 'Nov 19', value: 'Nothing goes public without your yes' },
    { name: 'Nov 14', value: 'Keep sign-up forms short' },
  ],
  did: [
    { name: '7:12 AM', value: 'Started Plant reminders' },
    { name: '7:05 AM', value: 'Started Faster photo search' },
    { name: 'Dec 21', value: 'Closed Seed list, finished' },
  ],
  archived: [
    { name: 'Dec 21', value: 'Seed list members can print' },
    { name: 'Dec 3', value: 'Garden map on the website' },
  ],
};
