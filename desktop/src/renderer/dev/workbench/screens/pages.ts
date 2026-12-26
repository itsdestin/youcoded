// Pages: the view, open pages (fixtures/pages.ts), the library and dialogs. Connection pages open on their
// approval step.
import type { ScreenEntry } from './types';

const pg = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['pages', ...tags] });
const PHONE = { width: 390, height: 844 };
const PICK_AGY: NonNullable<ScreenEntry['open']> = ['Model:…', { do: 'click', target: { role: 'button', labelStarts: 'Gemini 4 Neon' } }];


// Pages sharing pictures. WHY generated: every screen is pictured at desktop and phone width in a few states, and every entry is the
// same shape (a real screen plus the fake channels' start state); the list stays one readable table.
const sh = (name: string, extra: Record<string, string> = {}, phone = false): ScreenEntry => ({
  ...pg(name, 'view', 'sharing', ...(phone ? ['narrow'] : [])),
  params: { ...extra },
  ...(phone ? { viewport: PHONE } : {}),
  newIn: 'after',
});
const MONEY = 'pages/page/page-money';
const FOCUS = 'pages/focus/page-money';
// Design round 2 (2026-12-09): the owner's picks and changes, drawn again with new design ids (round 1 above stays).
// Each screen is shot at desktop and phone width; `both` writes the pair.
const both = (name: string, extra: Record<string, string> = {}, phoneName?: string): ScreenEntry[] => [
  sh(name, extra),
  sh(phoneName ?? `${name}-phone`, extra, true),
];
// WHY a helper: every Share picture is the real page with its real Share button, at desktop and phone width; `open` lists what is
// pressed first (the plain `.../share` name opens the popup itself).
const band = (name: string, params: Record<string, string>, open: readonly string[]): ScreenEntry[] => [false, true].map((phone) => ({
  ...pg(phone ? `${name}-phone` : name, 'view', 'sharing', ...(phone ? ['narrow'] : [])), params, ...(open.length ? { open: [...open] } : {}),
  ...(phone ? { viewport: PHONE } : {}), newIn: 'after' as const,
}));
const SETTINGS_TAGS = ['pages', 'dialog', 'sharing'];
const R2: readonly ScreenEntry[] = [
  // A. The Share flow: the real Share button in the page's band opens the real popup against the workbench's fake sharing channels;
  // later steps are reached by pressing, as a person does. (Round 2's gate `pagesSharing=r2-publish` is gone.)
  ...([['summary', []], ['who', ['Continue']], ['done-public', ['Continue', 'Everyone, in the marketplace…']], ['done-private', ['Continue', 'Only people I send it to…']]] as const).flatMap(([st, open]) =>
    band(`${MONEY}/share#r2-publish-${st}`, { shareState: 'none' }, open)),
  // The states the drawings do not show, in the same popup: still preparing, preparing failed, too large, nothing to include, publishing failed.
  ...([['preparing', { shareStall: 'prepare' }, []], ['prepare-failed', { shareFail: 'OFFLINE' }, []], ['too-big', { shareBig: '1' }, []], ['no-entries', { shareEntries: 'none' }, []],
    ['publish-failed', { sharePublishFail: 'NO_GITHUB' }, ['Continue', 'Only people I send it to…']]] as const).flatMap(([st, extra, open]) =>
    band(`${MONEY}/share#flow-${st}`, { shareState: 'none', ...extra }, open)),
  // The page's band with its Share button, and the one page where the button is not offered (a page that came from someone else).
  ...band(`${MONEY}#share-button`, { shareState: 'none' }, []).map((e, i) => (i ? e : { ...e, sameAs: { name: MONEY, why: 'the plain page now carries the Share button in its band' } })),
  ...band(`${MONEY}#share-button-not-yours`, { shareState: 'not-yours' }, []),
  // B. Sharing in Page settings, driven by the real share state (the workbench's fake answers it: `shareState=`). One large row in
  // three states (public also with a changed page), the Sharing page behind it, and the shared loading / error parts.
  ...([['none', 'none'], ['link', 'link'], ['public', 'public'], ['loading', 'loading'], ['failed', 'failed']] as const).flatMap(([nm, st]) =>
    both(`pages/library/settings#sharing-${nm}`, { pagesSettings: 'page-money', shareState: st, pagesSettingsView: 'sharing' }, `pages/library/settings#sharing-${nm}-phone`).map((e, i) => ({
      ...e, tags: i ? [...SETTINGS_TAGS, 'narrow'] : SETTINGS_TAGS, params: { pagesSettings: 'page-money', shareState: st, pagesSettingsView: 'sharing' },
      // WHY: not shared is the settings window's own start state, so on a tall window these pictures equal the plain settings ones.
      ...(nm === 'none' && !i ? { sameAs: { name: 'pages/library/settings#automations', why: 'not shared is the start state of Page settings' } } : {}),
    })))
  ,
  ...([['link', 'Shared with a link…'], ['public', 'Public in the marketplace…'], ['public-changed', 'Public in the marketplace…']] as const).flatMap(([nm, row]) =>
    both(`pages/library/settings#sharing-${nm}-page`, {}, `pages/library/settings#sharing-${nm}-page-phone`).map((e, i) => ({
      ...e, tags: i ? [...SETTINGS_TAGS, 'narrow'] : SETTINGS_TAGS, params: { pagesSettings: 'page-money', shareState: nm },
      // WHY open: the row is pressed as a person would, so the picture proves the back arrow and the title "Sharing".
      open: [row],
    }))),
  // The undrawn case the owner decided (2026-12-11): the install count is unknown, so the second line is simply left out.
  ...both('pages/library/settings#sharing-public-noinstalls', {}, 'pages/library/settings#sharing-public-noinstalls-phone').map((e, i) => ({
    ...e, tags: i ? [...SETTINGS_TAGS, 'narrow'] : SETTINGS_TAGS, params: { pagesSettings: 'page-money', shareState: 'public', shareInstalls: 'unknown', pagesSettingsView: 'sharing' },
  })),
  ...both('pages/library/settings#sharing-public-noinstalls-page', {}, 'pages/library/settings#sharing-public-noinstalls-page-phone').map((e, i) => ({
    ...e, tags: i ? [...SETTINGS_TAGS, 'narrow'] : SETTINGS_TAGS, params: { pagesSettings: 'page-money', shareState: 'public-changed', shareInstalls: 'unknown' }, open: ['Public in the marketplace…'],
  })),
  // C. Listing: C1 main column + rail, C2 one column, C3 a plugin with the page inside "What's inside"
  // The listing page, drawn from the page's own facts (what the real app can show with no marketplace catalog): opened from the Sharing page's
  // "View in the marketplace" row. `unknown` = no install count (every page today); the other shows a known count. Phone width too.
  ...([['', { shareInstalls: 'unknown' }, false], ['-installs', {}, false], ['-phone', { shareInstalls: 'unknown' }, true]] as const).map(([suffix, extra, phone]) => ({
    ...pg(`pages/library/settings#listing${suffix}`, 'dialog', 'sharing', ...(phone ? ['narrow'] : [])),
    params: { pagesSettings: 'page-money', shareState: 'public', ...extra }, open: ['Public in the marketplace…', suffix === '-installs' ? 'View in the marketplace 128 installs' : 'View in the marketplace'], ...(phone ? { viewport: PHONE } : {}), newIn: 'after' as const,
  })),
  // The listing page's two buttons (task 22): Install and Create your own hand over to the same "Add <name>" popup Import uses; the states the
  // drawings do not show (looking it up, could not) are in the app's shared parts.
  ...([['install', {}, ['Install']], ['create-own', {}, ['Create your own']], ['install-checking', { shareStall: 'inspect' }, ['Install']], ['install-failed', { shareFail: 'LINK_OFFLINE' }, ['Install']]] as const).map(([st, extra, press]) => ({
    ...pg(`pages/library/settings#listing-${st}`, 'dialog', 'sharing'),
    params: { pagesSettings: 'page-money', shareState: 'public', ...extra }, open: ['Public in the marketplace…', 'View in the marketplace 128 installs', ...press], newIn: 'after' as const,
    // Install and Create your own open the same popup; the difference is only in what Add does afterwards.
    ...(st === 'create-own' ? { sameAs: { name: 'pages/library/settings#listing-install', why: 'both buttons open the same Add popup' } } : {}),
  })),
  // D. Add a page: the real popup of three rows, then Import, then the Add popup, reached by pressing as a person does. The fake channels
  // answer the link / file (page-share-mock.ts). All share the base name 'pages/library/add' (the one registered screen); the states are `#...`.
  ...([['menu', {}, []], ['import', {}, ['Import a shared page…']],
    ['confirm', {}, ['Import a shared page…', 'Open a file…']],
    // The states the drawings do not show, each in the app's shared parts: checking, a link that is gone, one that cannot be reached,
    // a page already added (same version / another version), and adding failing.
    ['checking', { shareStall: 'inspect' }, ['Import a shared page…', 'Open a file…']],
    ['link-gone', { shareFail: 'LINK_GONE' }, ['Import a shared page…', 'Open a file…']],
    ['offline', { shareFail: 'LINK_OFFLINE' }, ['Import a shared page…', 'Open a file…']],
    ['already-same', { shareExisting: 'same-content' }, ['Import a shared page…', 'Open a file…']],
    ['already-older', { shareExisting: 'older' }, ['Import a shared page…', 'Open a file…']],
    ['add-failed', { shareAddFail: 'WRITE_FAILED' }, ['Import a shared page…', 'Open a file…', 'Add']],
  ] as const).flatMap(([st, extra, open]) => both(`pages/library/add#${st}`, { ...extra }, `pages/library/add#${st}-phone`).map((e) => ({ ...e, ...(open.length ? { open: [...open] } : {}) }))),
  // E. Program warning at first open: a page that came from someone else (`pagesForeign`) shows the warning with the tick inside it.
  { ...pg('pages/page/page-work-board#firstrun-foreign', 'view', 'sharing'), params: { pagesForeign: '1' }, newIn: 'after' as const },
  { ...pg('pages/focus/page-work-board#firstrun-foreign-phone', 'view', 'sharing', 'narrow'), params: { pagesForeign: '1' }, viewport: PHONE, newIn: 'after' as const },
  // F. Update banner on the real update channels (the fake answers `shareUpdate`): a copy you did not change (Update), one you changed (Review update),
  // the popup, the dot in the side list (the page shown is another, so only the dot is new), and the states the drawings do not show.
  { ...pg(`${MONEY}#update-plain`, 'view', 'sharing'), params: { shareUpdate: 'plain' }, newIn: 'after' as const },
  { ...pg(`${MONEY}#update-changed`, 'view', 'sharing'), params: { shareUpdate: 'changed' }, newIn: 'after' as const },
  { ...pg(`${FOCUS}#update-banner-phone`, 'view', 'sharing', 'narrow'), params: { shareUpdate: 'changed' }, viewport: PHONE, newIn: 'after' as const },
  { ...pg(`${MONEY}#update-failed`, 'view', 'sharing'), params: { shareUpdate: 'plain', shareFail: 'SYNCING' }, open: ['Update'], newIn: 'after' as const },
  { ...pg(`${MONEY}/update-review`, 'view', 'sharing'), params: { shareUpdate: 'changed' }, newIn: 'after' as const },
  { ...pg(`${MONEY}/update-review#phone`, 'view', 'sharing', 'narrow'), params: { shareUpdate: 'changed' }, viewport: PHONE, newIn: 'after' as const },
  { ...pg(`${MONEY}/update-review#failed`, 'view', 'sharing'), params: { shareUpdate: 'changed', shareFail: 'SYNCING' }, open: ['Replace with the new one'], newIn: 'after' as const },
  // Keep my changes: the chat of the page with the updated copy waiting for an answer, and Keep refusing.
  { ...pg(`${MONEY}#keep-changes`, 'view', 'sharing', 'page-chat'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc', shareKeep: 'pending' }, newIn: 'after' as const },
  { ...pg(`${FOCUS}#keep-changes-phone`, 'view', 'sharing', 'page-chat', 'narrow'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc', shareKeep: 'pending' }, viewport: PHONE, newIn: 'after' as const },
  { ...pg(`${MONEY}#keep-changes-refused`, 'view', 'sharing', 'page-chat'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc', shareKeep: 'pending', shareKeepFail: '1' }, open: ['Keep this version'], newIn: 'after' as const },
];

// The real notes strip and settings line, on the fake channels (`shareNotes=`).
const NOTES_CHAT = { pageChat: 'open', seed: 'bubbles-page-money-cc' };
const NOTES: readonly ScreenEntry[] = [
  ...(['waiting', 'changed', 'declined'] as const).map((st) => ({ ...pg(`${MONEY}#notes-${st}`, 'view', 'sharing', 'page-chat'), params: { ...NOTES_CHAT, shareNotes: st }, newIn: 'after' as const })),
  { ...pg(`${FOCUS}#notes-waiting-phone`, 'view', 'sharing', 'page-chat', 'narrow'), params: { ...NOTES_CHAT, shareNotes: 'waiting' }, viewport: PHONE, newIn: 'after' as const },
  // A paired phone: it may read and decline, and the computer is where Allow is.
  { ...pg(`${FOCUS}#notes-waiting-paired`, 'view', 'sharing', 'page-chat', 'narrow'), params: { ...NOTES_CHAT, shareNotes: 'waiting', connection: 'remote' }, viewport: PHONE, newIn: 'after' as const },
  { ...pg('pages/library/settings#notes-paired', 'dialog', 'sharing', 'narrow'), params: { pagesSettings: 'page-money', shareNotes: 'declined', connection: 'remote' }, viewport: PHONE, newIn: 'after' as const },
  { ...pg('pages/library/settings#notes', 'dialog', 'sharing'), params: { pagesSettings: 'page-money', shareNotes: 'allowed' }, newIn: 'after' as const },
  { ...pg('pages/library/settings#notes-phone', 'dialog', 'sharing', 'narrow'), params: { pagesSettings: 'page-money', shareNotes: 'declined' }, viewport: PHONE, newIn: 'after' as const },
];

// Design round 3 (2026-12-11): DRAWN OPTIONS for screens that were approved in words but never drawn (components/pages/sharing/
// ShareDesignsR3.tsx). WHY listed here: each is opened by name in the photo-only build only; none exists in the real app.
const CHAT_OPEN = { pageChat: 'open', seed: 'bubbles-page-money-cc' };
const r3 = (name: string, phone = false, params: Record<string, string> = {}, open: ScreenEntry['open'] = undefined): ScreenEntry => ({
  ...pg(name, 'view', 'sharing', 'drawing', ...(phone ? ['narrow'] : [])), params, ...(phone ? { viewport: PHONE } : {}), ...(open ? { open } : {}), newIn: 'after' as const,
});
// WHY an "-end" picture: the popups are the app's real size and scroll, so the foot of a long one is photographed after scrolling it.
const SCROLL_END = [{ do: 'scroll', dir: 'down', times: 4 }] as const;
const R3: readonly ScreenEntry[] = [
  // Personal details found (Share step 1)
  r3(`${MONEY}/r3-personal-a`), r3(`${MONEY}/r3-personal-a-end`, false, {}, SCROLL_END), r3(`${MONEY}/r3-personal-a-phone`, true),
  r3(`${MONEY}/r3-personal-b`), r3(`${MONEY}/r3-personal-b-phone`, true),
  r3(`${MONEY}/r3-personal-b-list`), r3(`${MONEY}/r3-personal-b-list-phone`, true),
  r3(`${MONEY}/r3-personal-c`), r3(`${MONEY}/r3-personal-c-phone`, true), r3(`${MONEY}/r3-personal-c-undone`),
  // Notes for the assistant
  r3('pages/library/r3-notes-a'), r3('pages/library/r3-notes-a-end', false, {}, SCROLL_END), r3('pages/library/r3-notes-a-phone', true),
  r3(`${MONEY}/r3-notes-b`, false, CHAT_OPEN), r3(`${MONEY}/r3-notes-b-phone`, true, CHAT_OPEN), r3(`${MONEY}/r3-notes-b-changed`, false, CHAT_OPEN),
  r3(`${MONEY}/r3-notes-b-read`, false, CHAT_OPEN), r3(`${MONEY}/r3-notes-b-read-phone`, true, CHAT_OPEN),
  // Suggested automations (the Add card)
  r3('pages/library/r3-auto-a'), r3('pages/library/r3-auto-a-end', false, {}, SCROLL_END), r3('pages/library/r3-auto-a-phone', true),
  r3('pages/library/r3-auto-b'), r3('pages/library/r3-auto-b-phone', true),
  r3('pages/library/r3-auto-c'), r3('pages/library/r3-auto-c-phone', true),
  r3('pages/library/r3-auto-c-list'), r3('pages/library/r3-auto-c-list-phone', true),
];

// Design round 4 (2026-12-11): DRAWN OPTIONS for where shared pages appear in the marketplace, a plugin's page, and the notes line in Page
// settings (components/pages/sharing/ShareDesignsR4.tsx). WHY listed here: each opens by name in the photo-only build only.
const r4 = (name: string, area: string, phone = false, params: Record<string, string> = {}): ScreenEntry => ({
  name, tags: [area, 'view', 'sharing', 'drawing', ...(phone ? ['narrow'] : [])], params, ...(phone ? { viewport: PHONE } : {}), newIn: 'after' as const,
});
const R4: readonly ScreenEntry[] = [
  ...['a', 'b', 'c'].flatMap((k) => [r4(`marketplace/r4-browse-${k}`, 'marketplace'), r4(`marketplace/r4-browse-${k}-phone`, 'marketplace', true)]),
  r4('marketplace/detail/r4-plugin-a', 'marketplace'), r4('marketplace/detail/r4-plugin-a-phone', 'marketplace', true),
  r4('pages/library/r4-plugin-b', 'pages'), r4('pages/library/r4-plugin-b-phone', 'pages', true),
  r4('pages/library/r4-plugin-add', 'pages'), r4('pages/library/r4-plugin-add-phone', 'pages', true),
  { ...r4('pages/library/settings/r4-notes-line', 'pages', false, { pagesSettings: 'page-money' }), sameAs: { name: 'pages/library/settings#notes', why: 'allowed notes are the start state of Page settings' } },
  r4('pages/library/settings/r4-notes-line-phone', 'pages', true, { pagesSettings: 'page-money' }),
];

// Design round 5 (2026-12-12): DRAWN OPTIONS for saving a file when GitHub is not connected, and a newer file of a page you have
// (components/pages/sharing/ShareDesignsR5.tsx). WHY listed here: each opens by name in the photo-only build only.
const R5: readonly ScreenEntry[] = [
  ...['a', 'b', 'c'].flatMap((k) => [r3(`${MONEY}/r5-nogh-${k}`), r3(`${MONEY}/r5-nogh-${k}-phone`, true)]),
  r4('pages/library/settings/r5-nogh-settings', 'pages', false, { pagesSettings: 'page-money', shareState: 'none', pagesSettingsView: 'sharing' }),
  r4('pages/library/settings/r5-nogh-settings-phone', 'pages', true, { pagesSettings: 'page-money', shareState: 'none', pagesSettingsView: 'sharing' }),
  ...['b', 'c'].flatMap((k) => [r3(`pages/library/r5-file-${k}`), r3(`pages/library/r5-file-${k}-phone`, true)]),
];

// The Inbox (components/inbox/) on a made-up list (inbox/drawing.ts). `manager` draws the unbuilt manager around it.
const inbox = (name: string, params: Record<string, string> = {}, phone = false): ScreenEntry => ({
  ...pg(`inbox#${name}`, 'view', 'inbox', ...(phone ? ['narrow'] : [])),
  params: { inbox: '1', ...params }, ...(phone ? { viewport: PHONE } : {}), newIn: 'after' as const,
});
const managed = (name: string, words: string, params: Record<string, string> = {}, phone = false): ScreenEntry =>
  inbox(name, { inboxManager: '1', seed: `bubbles-manager-${words}-cc`, ...params }, phone);
const INBOX: readonly ScreenEntry[] = [
  inbox('main'),
  ...['thin', 'saved', 'stopped', 'causes', 'elsewhere', 'plan', 'clear'].map((s) => inbox(s, { inboxState: s })),
  inbox('delete', { inboxState: 'photos' }),
  { ...inbox('delete-always', { inboxState: 'photos' }), open: ['Always allow'] },
  inbox('edit', { inboxState: 'budget' }),
  { ...inbox('snooze'), open: ['Snooze'] },
  inbox('phone', {}, true),
  inbox('away', { inboxState: 'away' }),
  inbox('phone-away', { inboxState: 'away' }, true),
  inbox('phone-stopped', { inboxState: 'stopped' }, true),
  inbox('phone-delete', { inboxState: 'photos' }, true),
  inbox('phone-thin', { inboxState: 'thin' }, true),
  managed('manager', 'waiting'),
  managed('manager-reset', 'fresh'),
  managed('manager-notes', 'waiting', { inboxTab: 'notes' }),
  managed('manager-notes-more', 'waiting', { inboxTab: 'notes-more' }),
  managed('manager-away', 'away', { inboxState: 'away' }),
  managed('manager-phone', 'waiting', {}, true),
  { ...managed('manager-phone-open', 'waiting', {}, true), open: ['Ask the manager'] },
];

export const PAGES: readonly ScreenEntry[] = [
  pg('pages', 'view'),
  { ...pg('pages/library#load-failed', 'view', 'error-state'), params: { fail: 'pages.list' } },
  { ...pg('pages#empty', 'view', 'empty-state'), scenario: 'empty' },
  pg('pages/page/page-paint', 'view'),
  pg('pages/focus/page-paint', 'view'),
  // The style kit showcase (fixtures/kit-pieces-page.ts); the `#phone-…` states open another section first.
  { ...pg('pages/page/page-kit-pieces', 'view', 'kit'), params: { pagesKit: '1' } },
  // The page kit's dropdown open (page-kit.ts).
  { ...pg('pages/page/page-kit-pieces#menu-open', 'view', 'kit'), params: { pagesKit: '1', pagesMenu: 'kind' },
    // Wait for the keyboard mark, not the list or `:focus`: Escape reaches the page only once the keyboard is in its
    // frame, which only the frame knows; otherwise it closes the page.
    frameReady: 'body:has(.yc-menu[role="listbox"]) #k-meal[data-has-keyboard]',
    escapeStepsBack: 'the first Escape closes the open dropdown list inside the page (as the browser list did), so the app stays on the page' },
  { ...pg('pages/focus/page-kit-pieces#phone', 'view', 'kit', 'narrow'), params: { pagesKit: '1' }, viewport: PHONE },
  { ...pg('pages/focus/page-kit-pieces#phone-controls', 'view', 'kit', 'narrow'), params: { pagesKit: 'controls' }, viewport: PHONE },
  { ...pg('pages/focus/page-kit-pieces#phone-layout', 'view', 'kit', 'narrow'), params: { pagesKit: 'layout' }, viewport: PHONE },
  ...INBOX,
  pg('pages/page/page-money', 'view', 'money'),
  // Public-demo shots use the site's fictional data.
  { ...pg('pages/focus/page-home#site', 'view', 'site'), scenario: 'site', frameReady: '.room' },
  // The page's assistant beside Money, floating over the page, open and hidden (pages-finish step 3, round 3),
  // holding a conversation about the page (fixtures/bubbles/page-money-cc.jsonl). Hidden, on a computer, is
  // pages/page/page-money itself: every page now shows the round chat button.
  { ...pg('pages/page/page-money#chat-float', 'view', 'money', 'page-chat'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc' } },
  { ...pg('pages/focus/page-money#chat-phone', 'view', 'money', 'page-chat', 'narrow'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc' }, viewport: PHONE },
  // The Undo round (pages-finish step 3): the page's earlier versions, opened from the chat's header (Destin's pick).
  { ...pg('pages/page/page-money#chat-versions', 'view', 'money', 'page-chat'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc', pageVersions: 'open' } },
  { ...pg('pages/focus/page-money#chat-phone-versions', 'view', 'money', 'page-chat', 'narrow'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc', pageVersions: 'open' }, viewport: PHONE },
  { ...pg('pages/focus/page-money#chat-phone-closed', 'view', 'money', 'page-chat', 'narrow'), params: { pageChat: 'closed', seed: 'bubbles-page-money-cc' }, viewport: PHONE },
  { ...pg('pages/focus/page-money#site', 'view', 'site'), scenario: 'site' },
  { ...pg('pages/focus/page-home#site-phone', 'view', 'site', 'narrow'), scenario: 'site', viewport: PHONE, frameReady: '.room' },
  { ...pg('pages/focus/page-money#site-phone', 'view', 'site', 'narrow'), scenario: 'site', viewport: PHONE },
  { ...pg('pages/page/page-kit-pieces#float', 'view', 'kit'), params: { chrome: 'float', pagesKit: '1' } },
  pg('pages/page/page-weather', 'view', 'approval'),
  pg('pages/page/page-task-board', 'view', 'approval'),
  { ...pg('pages/page/page-task-board#phone-keys', 'view', 'approval'), params: { pagesPhone: '1' } },
  pg('pages/page/page-headlines', 'view', 'approval'),
  pg('pages/page/page-link-reader', 'view', 'approval'),
  pg('pages/page/page-weekly-briefing', 'view', 'approval'),
  pg('pages/page/page-work-board', 'view', 'approval'),
  pg('pages/page/page-project-chats', 'view', 'approval'),
  { ...pg('pages/page/page-waiting', 'view', 'approval'), newIn: 'after' },
  pg('pages/page/page-home', 'view', 'approval'),
  { ...pg('pages/page/page-home#key', 'view', 'approval'), params: { pagesStep: 'keys' } },
  { ...pg('pages/page/page-home#refused', 'view', 'approval', 'error-state'), params: { pagesHome: 'refused' } },
  { ...pg('pages/page/page-home#connected', 'view'), params: { pagesHome: 'connected' }, frameReady: '.room' },
  // Finishing Pages, step 1 (2026-10-24): a recipe page (what it may do, two-part sign-in,
  // the "together" line); the "Open this website?" ask; Page settings for three pages.
  { ...pg('pages/page/page-family-calendar', 'view', 'approval'), newIn: 'after' },
  { ...pg('pages/page/page-family-calendar#key', 'view', 'approval'), params: { pagesStep: 'keys' }, newIn: 'after' },
  { ...pg('pages/page/open-website', 'dialog'), newIn: 'after' },
  // Finishing Pages, step 2 (files): one approval card per level, and Page settings' Files section.
  { ...pg('pages/page/page-photo-board', 'view', 'approval'), newIn: 'after' },
  { ...pg('pages/page/page-photo-board#chosen', 'view', 'approval'), open: ['Choose folder…'], newIn: 'after' },
  { ...pg('pages/page/page-budget', 'view', 'approval'), newIn: 'after' },
  { ...pg('pages/page/page-file-browser', 'view', 'approval'), newIn: 'after' },
  // YouCoded's own file chooser for a phone's browser (step 2 deck, Q-remote-pick).
  { ...pg('pages/page/file-chooser', 'dialog'), params: { pagesChooserAt: 'Pictures', pagesChooserPick: 'IMG_2403.jpg' }, newIn: 'after' },
  { ...pg('pages/page/file-chooser#list', 'dialog'), params: { pagesChooserAt: 'Documents/Budgets', pagesChooserView: 'list', pagesChooserPick: 'Budget 2026.xlsx' }, newIn: 'after' },
  { ...pg('pages/page/file-chooser#places-open', 'dialog'), params: { pagesChooserAt: 'Pictures', pagesChooserPlaces: 'open' }, newIn: 'after' },
  { ...pg('pages/page/file-chooser#save', 'dialog'), params: { pagesChooser: 'save', pagesChooserAt: 'Documents/Budgets', pagesChooserView: 'list' }, newIn: 'after' },
  { ...pg('pages/page/file-chooser#phone', 'dialog', 'narrow'), params: { pagesChooserAt: 'Pictures' }, viewport: PHONE, newIn: 'after' },
  { ...pg('pages/page/file-chooser#phone-list', 'dialog', 'narrow'), params: { pagesChooserAt: 'Documents/Budgets', pagesChooserView: 'list' }, viewport: PHONE, newIn: 'after' },
  pg('pages/page/page-analytics', 'view', 'approval'),
  pg('pages/page/page-trip-board', 'view', 'approval', 'error-state'),
  // Automations (built in, pages-finish step 4, design stage — automations-mock.ts answers).
  pg('automations', 'view', 'automations'),
  { ...pg('automations/first-run', 'view', 'automations', 'empty-state'), scenario: 'empty' },
  // A card opens Automation details (round 2); its states share the one popup.
  pg('automations/details', 'automations'),
  { ...pg('automations/details#runs', 'automations'), params: { autoView: 'runs' } },
  { ...pg('automations/details#subscription', 'automations'), params: { autoView: 'subscription' } },
  // Plan deck round 2: the lower settings (missed runs, still running when due, runs on).
  { ...pg('automations/details#lower', 'automations'), params: { autoView: 'lower' } },
  // One advanced setting opened, to show its explanation and choices (plan deck round 3 C-rules).
  { ...pg('automations/details#lower-open', 'automations'), params: { autoView: 'lower-open' } },
  { ...pg('automations/details#add-menu', 'automations'), params: { autoView: 'add-menu' } },
  { ...pg('automations/details#new', 'automations'), params: { autoView: 'new' } },
  // 2026-11-12 round: adding a permission by hand, Describe it…, the runs-per-day cap, Delete.
  { ...pg('automations/details#commands', 'automations'), params: { autoView: 'commands' }, newIn: 'after' },
  { ...pg('automations/details#add-folder', 'automations'), params: { autoView: 'add-folder' }, newIn: 'after' },
  { ...pg('automations/details#add-command', 'automations'), params: { autoView: 'add-command' }, newIn: 'after' },
  { ...pg('automations/details#add-site', 'automations'), params: { autoView: 'add-site' }, newIn: 'after' },
  { ...pg('automations/details#describe', 'automations'), params: { autoView: 'describe' }, newIn: 'after' },
  { ...pg('automations/details#describe-result', 'automations'), params: { autoView: 'describe-result' }, newIn: 'after' },
  { ...pg('automations/details#cap', 'automations'), params: { autoView: 'cap' }, newIn: 'after' },
  { ...pg('automations/details#delete', 'automations'), params: { autoView: 'delete' }, newIn: 'after' },
  // The day's limit used up: Run now is greyed and says why (review deck Q-cap).
  { ...pg('automations/details#limit', 'automations'), params: { autoView: 'limit' }, newIn: 'after' },
  { ...pg('automations#phone', 'view', 'automations', 'narrow'), viewport: PHONE, mark: 'automations' },
  { ...pg('automations/details#phone', 'automations', 'narrow'), viewport: PHONE },
  // A page's own automations, in its Page settings (the Money page has the morning check).
  { ...pg('pages/library/settings#automations', 'automations'), params: { pagesSettings: 'page-money' } },
  // Delete page (step 4d deck, Q-deletepage): the button at the foot, and its warning with a choice per automation.
  { ...pg('pages/library/settings#foot', 'automations'), params: { pagesSettings: 'page-money', pagesSettingsView: 'foot' }, newIn: 'after', sameAs: { name: 'pages/library/settings#automations', why: 'this page\'s settings fit without scrolling in some themes, so the foot is already showing' } },
  { ...pg('pages/library/settings#delete', 'automations'), params: { pagesSettings: 'page-money', pagesSettingsView: 'delete' }, newIn: 'after' },
  // Office documents need the editor add-on (fixtures/office.ts).
  pg('office/home', 'view', 'office'),
  { ...pg('office/home#menu', 'view', 'office'), params: { officeHome: 'menu' } },
  { ...pg('office/rename', 'dialog', 'office'), params: { officeHome: 'rename' } },
  { ...pg('office/home#search', 'view', 'office'), params: { officeHome: 'search' } },
  { ...pg('office/home#hover', 'view', 'office'), params: { officeHome: 'hover' } },
  // Tall enough to include the list's "Show all".
  { ...pg('office/home#show-all', 'view', 'office'), viewport: { width: 1440, height: 1500 } },
  { ...pg('office/first-run', 'view', 'office', 'empty-state'), scenario: 'empty' },
  pg('office/document', 'view', 'office'),
  pg('office/spreadsheet', 'view', 'office'),
  pg('office/presentation', 'view', 'office'),
  pg('office/document-comments', 'view', 'office'),
  pg('office/spreadsheet-comments', 'view', 'office'),
  pg('office/versions', 'dialog', 'office'),
  // Pages sharing, on the real screens against the workbench's fake sharing channels (components/pages/sharing/).
  ...R2,
  ...R3,
  ...NOTES,
  ...R4,
  ...R5,
  pg('pages/library', 'view'),
  // Page settings replaced the connections window (pages-finish deck 2, Q-settingswindow).
  { ...pg('pages/library/settings', 'dialog'), newIn: 'after' },
  { ...pg('pages/library/settings#calendar', 'dialog'), params: { pagesSettings: 'page-family-calendar' }, newIn: 'after' },
  { ...pg('pages/library/settings#work-board', 'dialog'), params: { pagesSettings: 'page-work-board' }, newIn: 'after' },
  { ...pg('pages/library/settings#files', 'dialog'), params: { pagesSettings: 'page-recipes' }, newIn: 'after' },
  { ...pg('pages/library/settings#phone', 'dialog', 'narrow'), params: { pagesSettings: 'page-family-calendar' }, viewport: PHONE, newIn: 'after' },
  { ...pg('pages/page/open-website#phone', 'dialog', 'narrow'), viewport: PHONE, newIn: 'after' },
  // (pages/library/edit is gone: Edit in chat opens the page with its own chat now, pictured as #chat-float.)
  pg('pages/create', 'dialog'),
  { ...pg('pages/create#antigravity', 'dialog'), open: PICK_AGY },
  { ...pg('pages/create#antigravity-signed-out', 'dialog', 'sign-in', 'error-state'), params: { antigravity: 'signed-out' }, open: [...PICK_AGY, 'Create session'] },
  { ...pg('pages/create#antigravity-signing-in', 'dialog', 'sign-in'), params: { antigravity: 'signed-out', signIn: 'waiting' }, open: [...PICK_AGY, 'Create session', 'Sign in with Google'] },
  { ...pg('pages/create#antigravity-not-installed', 'dialog', 'error-state'), params: { antigravity: 'not-installed' }, open: [...PICK_AGY, 'Create session'] },
  { ...pg('pages#phone', 'view', 'narrow'), viewport: PHONE },
  { ...pg('pages/library#phone', 'view', 'narrow'), viewport: PHONE },
];
