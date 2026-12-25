// DRAWN, NOT BUILT: made-up chats behind the Inbox pictures, as the list main would send. Practice app only.
import type { InboxBackground, InboxItem, InboxSnapshot, InboxStop } from '../../../../shared/inbox-types';

const param = (name: string) => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get(name));
/** `?inboxState=`: which moment is drawn. */
export type InboxState = 'main' | 'thin' | 'saved' | 'photos' | 'budget' | 'stopped' | 'causes' | 'elsewhere' | 'plan' | 'away' | 'clear';
export const inboxState = (): InboxState => (param('inboxState') as InboxState | null) ?? 'main';
/** `?inboxTab=`: the manager's notes (`notes`, `notes-more`), or the manager where a phone starts on the list. */
export const inboxTab = () => param('inboxTab');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

interface Made { id: string; project: string; chat: string; ago: number; title?: string; story?: InboxBackground; job?: string }
function item(m: Made, rest: Partial<InboxItem> & Pick<InboxItem, 'kind'>): InboxItem {
  const background = m.story || m.job ? { ...m.story, ...(m.job ? { job: m.job } : {}) } : undefined;
  return {
    id: m.id, sessionId: `wb-${m.id}`, conversationId: `conv-${m.id}`, name: m.chat, cwd: `/home/you/${m.project}`, provider: 'claude',
    title: m.title ?? '', waitingSince: Date.now() - m.ago, ...(background ? { background } : {}), ...rest,
  };
}
const asking = (m: Made, tool: string, input: Record<string, unknown>, kind: 'question' | 'permission' | 'plan', more: Partial<InboxItem> = {}) =>
  item(m, { kind, ask: { requestId: `native-${m.id}`, payload: { tool_name: tool, tool_input: input } }, ...more });
const question = (m: Made & { title: string }, options: Array<{ label: string; description: string }>, more: Partial<InboxItem> = {}) =>
  asking(m, 'AskUserQuestion', { questions: [{ question: m.title, header: m.chat, options }] }, 'question', more);

const SIGN_UPS = { job: 'Let people sign up online', project: 'Garden planner' };
const phone = (ago: number, more: Partial<InboxItem> = {}, story?: InboxBackground) => question({
  ...SIGN_UPS, id: 'phone', chat: 'Sign-up page', ago, title: 'Should new members have to give a phone number?',
  story: story ?? {
    why: 'On November 14 you asked for a way to join the garden club without calling you.',
    now: 'The sign-up page works. It asks for a name and an email. Nobody else can see it yet.',
    holds: 'Opening sign-ups', takes: '1 minute. Easy to change later.',
  },
}, [
  { label: 'Leave it out (Recommended)', description: 'More people finish signing up. You email them when a plot opens.' },
  { label: 'Ask for it', description: 'You can call when a plot opens. Some people will give up on the form.' },
], more);
const welcome = (ago: number, more: Partial<InboxItem> = {}) => question({
  ...SIGN_UPS, id: 'welcome', chat: 'Welcome email', ago, title: 'What should the welcome email say?',
  story: {
    why: 'New members get an email as soon as they sign up online.',
    now: 'Two drafts are written. Both give the meeting days and where to find the shed key.',
    holds: 'Opening sign-ups', takes: '10 minutes. Easy to change later.',
  },
}, [
  { label: 'Short and warm (Recommended)', description: 'Four lines and a photo of the garden.' },
  { label: 'Everything at once', description: 'A full page, with the rules and a map of the plots.' },
], more);
const photos = (ago: number) => asking({
  id: 'photos', job: 'Free up space on your laptop', project: 'Photo sorter', chat: 'Tidy photo library', ago,
  story: {
    why: 'On November 17 you said your laptop was almost full.',
    now: 'It moved 214 second copies into a folder named Duplicates. One of each photo stays in your library.',
    holds: 'Freeing up 3 GB', takes: "1 minute. Can't be undone.",
  },
}, 'Bash', { command: 'rm -r ~/Pictures/Duplicates', description: 'Delete 214 duplicate photos' }, 'permission');
const issue = (ago: number) => item({
  id: 'issue', job: 'Send the December newsletter', project: 'Newsletter', chat: 'December issue', ago, title: 'The newsletter is ready for you to read',
  story: {
    why: 'On November 19 you asked for a December issue with the seed swap and the holiday hours.',
    now: 'It is written and laid out, with four photos. It goes to nobody until you say so.',
    holds: 'Sending it to 86 members', takes: '5 minutes. Easy to change until it is sent.',
  },
}, { kind: 'finished' });
const budget = (ago: number) => asking({
  id: 'budget', job: 'Keep the household budget up to date', project: 'Budget', chat: 'Monthly report', ago,
  story: {
    why: "You asked for each month's spending to be added up from your bank statement.",
    now: 'It read the November statement. Three lines of the budget need the real amounts.',
    holds: 'The November report', takes: '1 minute. Easy to change back.',
  },
}, 'Edit', {
  file_path: '/home/you/Budget/budget-2026.csv',
  old_string: 'November, Groceries, 400.00\nNovember, Garden supplies, 50.00\nNovember, Power, 90.00',
  new_string: 'November, Groceries, 438.15\nNovember, Garden supplies, 64.90\nNovember, Power, 91.20',
}, 'permission');

const working = (id: string, chat: string, project: string, tool: string, ago: number) => item({ id, chat, project, ago }, { kind: 'working', tool });
const WORKING = () => [
  working('search', 'Faster photo search', 'Photo sorter', 'Bash', 8 * MIN),
  working('plants', 'Plant reminders', 'Garden planner', 'Edit', 22 * MIN),
  working('recipes', 'Recipe import', 'Cookbook', 'WebFetch', 35 * MIN),
];
const banner = () => question({ id: 'banner', chat: 'Club banner', project: 'Garden planner', ago: 3 * HOUR, title: 'Which photo goes on the club banner?' },
  [{ label: 'The shed', description: '' }], { snoozedUntil: new Date().setHours(23, 30, 0, 0) });

/** A stopped card per cause, in the shape the computer sends. */
const stopped = (id: string, job: string, project: string, chat: string, ago: number, stop: Partial<InboxStop> & Pick<InboxStop, 'reason' | 'action'>) => {
  const base = item({ id, job, project, chat, ago }, { kind: 'stopped' });
  return { ...base, stop: { id, sessionId: base.sessionId ?? id, conversationId: base.conversationId, name: chat, cwd: base.cwd, provider: base.provider, at: base.waitingSince, ...stop } };
};
const resetAt = () => new Date().setHours(22, 0, 0, 0);
const STOPPED = () => [
  stopped('drop', 'Keep the household budget up to date', 'Budget', 'Monthly report', 50 * MIN, { reason: 'offline', action: 'retry', waits: 'tried-twice' }),
  stopped('limit', 'Find photos faster', 'Photo sorter', 'Faster photo search', 40 * MIN, { reason: 'limit', action: 'cancel', resetsAt: resetAt(), carry: { at: resetAt(), by: 'claude' } }),
  stopped('closed', 'Remind members to water their plants', 'Garden planner', 'Plant reminders', 9 * HOUR, { reason: 'cut-off', action: 'continue', appClosed: true }),
  stopped('stuck', 'Bring in recipes from the old site', 'Cookbook', 'Recipe import', 45 * MIN, { reason: 'stuck', action: 'stop' }),
];
const STOPPED_MORE = () => [
  stopped('back', 'Keep the household budget up to date', 'Budget', 'Monthly report', 3 * MIN, { reason: 'offline', action: 'cancel', carry: {} }),
  stopped('failed', 'Find photos faster', 'Photo sorter', 'Faster photo search', 12 * MIN, { reason: 'error', action: 'retry', provider: 'native', detail: 'The provider is overloaded. Try again in a moment.' }),
  stopped('crash', 'Remind members to water their plants', 'Garden planner', 'Plant reminders', 20 * MIN, { reason: 'crashed', action: 'open' }),
  stopped('menu', 'Bring in recipes from the old site', 'Cookbook', 'Recipe import', 25 * MIN, { reason: 'limit', action: 'open', waits: 'asking', resetsAt: resetAt() + 3 * DAY }),
];

export function drawnItems(state: InboxState = inboxState()): InboxItem[] {
  switch (state) {
    case 'clear': return [
      working('signup', 'Sign-up page', 'Garden planner', 'Edit', 2 * MIN), working('email', 'Welcome email', 'Garden planner', 'Edit', 2 * MIN),
      ...WORKING(), banner(),
    ];
    case 'stopped': return STOPPED();
    case 'causes': return STOPPED_MORE();
    case 'away': return [phone(35 * DAY), welcome(35 * DAY), photos(35 * DAY), issue(28 * DAY)];
    case 'saved': return [phone(3 * DAY, { saved: true, sessionId: null }), welcome(3 * DAY, { saved: true, sessionId: null })];
    // With no background there is no job, so these group by project and show their chat alone.
    case 'thin': return [phone(12 * MIN, {}, { why: 'On November 14 you asked for a way to join the garden club without calling you.', now: 'The sign-up page works. Nobody else can see it yet.' }),
      { ...welcome(2 * HOUR), background: undefined }, { ...photos(35 * MIN), background: undefined }];
    case 'photos': return [photos(35 * MIN), phone(12 * MIN), welcome(2 * HOUR)];
    case 'budget': return [budget(4 * HOUR), phone(12 * MIN), welcome(2 * HOUR)];
    case 'plan': return [
      asking({ id: 'plan', project: 'Cookbook', chat: 'Recipe import', ago: 6 * MIN, title: 'Has a plan for you to approve' },
        'ExitPlanMode', { plan: '1. Read the 40 recipes on the old site.\n2. Keep the photos.\n3. Show you five before adding the rest.' }, 'plan', { provider: 'native' }),
      item({ id: 'ccplan', project: 'Budget', chat: 'Monthly report', ago: HOUR, title: 'Has a plan for you to approve' }, { kind: 'plan' }),
    ];
    case 'elsewhere': return [
      item({ id: 'pw', project: 'Photo sorter', chat: 'Tidy photo library', ago: 4 * MIN, title: 'Waiting for your password' }, { kind: 'elsewhere' }),
      item({ id: 'maybe', project: 'Cookbook', chat: 'Recipe import', ago: 18 * MIN, title: 'Something in its terminal may be waiting for you' }, { kind: 'elsewhere', mayNeedYou: true }),
      item({ id: 'done', project: 'Newsletter', chat: 'December issue', ago: 3 * HOUR, title: 'December issue' }, { kind: 'finished' }),
      asking({ id: 'old', project: 'Budget', chat: 'Monthly report', ago: 2 * DAY, title: 'Wants to run: rm old-report.csv' }, 'Bash', {}, 'permission', { saved: true, sessionId: null }),
    ];
    default: return [phone(12 * MIN), welcome(2 * HOUR), photos(35 * MIN), issue(3 * HOUR), budget(4 * HOUR), ...WORKING(), banner()];
  }
}

export const drawnSnapshot = (items: InboxItem[]): InboxSnapshot => ({
  items, closed: {}, dot: items.some((i) => !i.snoozedUntil && i.kind !== 'finished' && i.kind !== 'working'),
});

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
