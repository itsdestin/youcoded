// Pages: the view, pages open in it (fixture ids, dev/workbench/fixtures/pages.ts), the
// focused view a pinned button opens, the library over it, and its dialogs. The
// connection pages open on their approval step — nothing in a page runs before a yes.
import type { ScreenEntry } from './types';
import { homeVariantEntries } from '../fixtures/home-variants/registry';

const pg = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['pages', ...tags] });
const PHONE = { width: 390, height: 844 };


// Pages sharing design pictures. WHY generated: six screens x two to three designs x a few states, and
// every entry is the same shape (a real screen plus the switch); the list stays one readable table.
const SEED = { pageChat: 'open', seed: 'bubbles-page-money-cc' };
const sh = (name: string, design: string, state = '', extra: Record<string, string> = {}, phone = false): ScreenEntry => ({
  ...pg(name, 'view', 'sharing', ...(phone ? ['narrow'] : [])),
  params: { pagesSharing: state ? `${design}:${state}` : design, ...extra },
  ...(phone ? { viewport: PHONE } : {}),
  newIn: 'after',
});
const MONEY = 'pages/page/page-money';
const FOCUS = 'pages/focus/page-money';
const SHARING: readonly ScreenEntry[] = [
  // 1. Publish a page
  ...(['summary', 'where', 'done'] as const).map((st) => sh(st === 'summary' ? `${MONEY}/share` : `${MONEY}/share#publish-a-${st}`, 'publish-a', st)),
  sh(`${MONEY}/share#publish-a-phone`, 'publish-a', 'summary', {}, true),
  ...(['summary', 'where', 'done'] as const).map((st) => sh(`${MONEY}#publish-b-${st}`, 'publish-b', st, SEED)),
  sh(`${FOCUS}#publish-b-phone`, 'publish-b', 'summary', SEED, true),
  // C is one scroll holding every step, so its summary and where pictures are the same panel.
  ...(['summary', 'where', 'done'] as const).map((st) => st === 'where'
    ? { ...sh(`${MONEY}#publish-c-${st}`, 'publish-c', st), sameAs: { name: `${MONEY}#publish-c-summary`, why: 'the side panel holds every step in one scroll, so both fit in one picture' } }
    : sh(`${MONEY}#publish-c-${st}`, 'publish-c', st)),
  sh(`${FOCUS}#publish-c-phone`, 'publish-c', 'summary', {}, true),
  // 2. A page's listing details
  sh('pages/library/share', 'listing-a'),
  sh('pages/library/share#listing-b', 'listing-b'),
  sh('pages/library/share#listing-c', 'listing-c'),
  sh('pages/library/share#listing-a-phone', 'listing-a', '', {}, true),
  sh('pages/library/share#listing-b-phone', 'listing-b', '', {}, true),
  sh('pages/library/share#listing-c-phone', 'listing-c', '', {}, true),
  // 3. Installing from a private link or a file
  sh('pages/library/share#install-a-paste', 'install-a', 'paste'),
  sh('pages/library/share#install-a-ask', 'install-a', 'ask'),
  sh('pages/library#install-b-field', 'install-b'),
  sh('pages/library/share#install-b-ask', 'install-b', 'ask'),
  sh(`${MONEY}#install-c`, 'install-c'),
  sh('pages/library/share#install-a-ask-phone', 'install-a', 'ask', {}, true),
  sh('pages/library#install-b-field-phone', 'install-b', '', {}, true),
  sh(`${FOCUS}#install-c-phone`, 'install-c', '', {}, true),
  // 4. An update is waiting
  sh(`${MONEY}#update-a`, 'update-a', 'plain'),
  sh(`${MONEY}#update-a-changed`, 'update-a', 'changed'),
  sh('pages/library#update-b-badge', 'update-b'),
  sh('pages/library/share#update-b', 'update-b', 'plain'),
  sh('pages/library/share#update-b-changed', 'update-b', 'changed'),
  sh(`${MONEY}#update-c`, 'update-c', 'plain'),
  sh(`${MONEY}#update-c-changed`, 'update-c', 'changed'),
  sh(`${FOCUS}#update-a-phone`, 'update-a', 'changed', {}, true),
  sh('pages/library/share#update-b-phone', 'update-b', 'changed', {}, true),
  // 5. First run of a program in an unreviewed page
  sh('pages/page/page-work-board#firstrun-a', 'firstrun-a'),
  sh('pages/page/page-work-board#firstrun-b', 'firstrun-b'),
  sh('pages/page/page-work-board#firstrun-c', 'firstrun-c'),
  sh('pages/page/page-work-board#firstrun-c-warn', 'firstrun-c', 'warn'),
  sh('pages/focus/page-work-board#firstrun-a-phone', 'firstrun-a', '', {}, true),
  sh('pages/focus/page-work-board#firstrun-b-phone', 'firstrun-b', '', {}, true),
  sh('pages/focus/page-work-board#firstrun-c-warn-phone', 'firstrun-c', 'warn', {}, true),
  // 6. Private sharing controls in Page settings
  ...(['a', 'b', 'c'] as const).map((v) => ({ ...sh(`pages/library/settings#share-${v}`, `settings-${v}`, '', { pagesSettings: 'page-money'}) , tags: ['pages', 'dialog', 'sharing'] })),
  ...(['a', 'b', 'c'] as const).map((v) => ({ ...sh(`pages/library/settings#share-${v}-phone`, `settings-${v}`, '', { pagesSettings: 'page-money' }, true), tags: ['pages', 'dialog', 'sharing', 'narrow'] })),
];

// Design round 2 (2026-12-09): the owner's picks and changes, drawn again with new design ids (round 1 above stays).
// Each screen is shot at desktop and phone width; `both` writes the pair.
const both = (name: string, design: string, state = '', extra: Record<string, string> = {}, phoneName?: string): ScreenEntry[] => [
  sh(name, design, state, extra),
  sh(phoneName ?? `${name}-phone`, design, state, extra, true),
];
const SETTINGS_TAGS = ['pages', 'dialog', 'sharing'];
const R2: readonly ScreenEntry[] = [
  // A. Publish popup
  ...(['summary', 'who', 'done-public', 'done-private'] as const).flatMap((st) => both(`${MONEY}/share#r2-publish-${st}`, 'r2-publish', st)),
  // B. Sharing in Page settings: one fold-out row, three states, closed and open
  ...(['none', 'link', 'public'] as const).flatMap((m) => ['', '-open'].flatMap((o) =>
    both(`pages/library/settings#r2-settings-${m}${o}`, 'r2-settings', `${m}${o}`, { pagesSettings: 'page-money' }).map((e, i) => ({
      ...e, tags: i ? [...SETTINGS_TAGS, 'narrow'] : SETTINGS_TAGS,
      // WHY: with nothing shared there is nothing to fold out, so the open and closed pictures are the same (shoot --check LOOK-ALIKE).
      ...(m === 'none' && o ? { sameAs: { name: `pages/library/settings#r2-settings-none${i ? '-phone' : ''}`, why: 'with nothing shared the row has nothing to fold out' } } : {}),
    })))),
  // The confirm step behind the Sharing page's red button (same in-place notice as Delete page).
  ...(['link-stop-ask', 'public-remove-ask'] as const).flatMap((st) =>
    both(`pages/library/settings#r2-settings-${st}`, 'r2-settings', st, { pagesSettings: 'page-money' }).map((e, i) => ({ ...e, tags: i ? [...SETTINGS_TAGS, 'narrow'] : SETTINGS_TAGS }))),
  // Round 6, the question "how do you end sharing": option A a row on the Sharing page, option B the named foot button.
  ...(['link-end-a', 'public-end-a', 'link-end-a-ask', 'link-end-b', 'public-end-b'] as const).flatMap((st) =>
    both(`pages/library/settings#r2-settings-${st}`, 'r2-settings', st, { pagesSettings: 'page-money' }).map((e, i) => ({
      ...e, tags: i ? [...SETTINGS_TAGS, 'narrow'] : SETTINGS_TAGS,
      // WHY: drawing B for a public page ends up identical to the open public row (shoot --check LOOK-ALIKE). These drawings are
      // superseded anyway: Destin decided 2026-12-11 there is no in-app way to end sharing.
      ...(st === 'public-end-b' ? { sameAs: { name: `pages/library/settings#r2-settings-public-open${i ? '-phone' : ''}`, why: 'the foot-button drawing matches the open public row' } } : {}),
    }))),
  // C. Listing: C1 main column + rail, C2 one column, C3 a plugin with the page inside "What's inside"
  ...['c1', 'c2'].flatMap((v) => [...both(`pages/library/share#r2-listing-${v}`, `r2-listing-${v}`), ...both(`pages/library/share#r2-listing-${v}-open`, `r2-listing-${v}`, 'open')]),
  ...both('pages/library/share#r2-listing-c3', 'r2-listing-c3'),
  // The same three listings on a taller window, so the whole layout (and where each column ends) is in one picture.
  ...['c1', 'c2', 'c3'].map((v) => ({ ...sh(`pages/library/share#r2-listing-${v}-tall`, `r2-listing-${v}`), viewport: { width: 1440, height: 1500 } })),
  // D. Add a page: the button, D1 popup, D2 menu, the paste/drop box, the confirm popup
  ...both('pages/library#r2-add-button', 'r2-add', 'button'),
  // WHY open: ['Add a page']: the menu is opened by clicking the button, as a person would (an always-open menu fails shoot's Escape check).
  ...both('pages/library#r2-add-d2', 'r2-add', 'd2').map((e) => ({ ...e, open: ['Add a page'] })),
  ...both('pages/library/share#r2-add-d1', 'r2-add', 'd1'),
  ...both('pages/library/share#r2-add-paste', 'r2-add', 'paste'),
  ...both('pages/library/share#r2-add-confirm', 'r2-add', 'confirm'),
  // E. Program warning at first open
  ...both('pages/page/page-work-board#r2-firstrun', 'r2-firstrun', '', {}, 'pages/focus/page-work-board#r2-firstrun-phone'),
  ...both('pages/page/page-work-board#r2-firstrun-ticked', 'r2-firstrun', 'ticked', {}, 'pages/focus/page-work-board#r2-firstrun-ticked-phone'),
  // F. Update banner (phone: a one-line banner that opens a bottom sheet), and the dot in the side list
  sh(`${MONEY}#r2-update-plain`, 'r2-update', 'plain'),
  sh(`${MONEY}#r2-update-changed`, 'r2-update', 'changed'),
  sh(`${MONEY}#r2-update-dot`, 'r2-update', 'dot'),
  sh(`${FOCUS}#r2-update-banner-phone`, 'r2-update', 'changed', {}, true),
  // The review popup (a normal narrow popup, desktop and phone); opened by its screen name.
  sh(`${MONEY}/update-review`, 'r2-update', 'review'),
  sh(`${MONEY}/update-review#r2-phone`, 'r2-update', 'review', {}, true),
];

const PAGES_LIST: readonly ScreenEntry[] = [
  pg('pages', 'view'),
  // The list couldn't be read: the full-screen error (gt-r1#B-3).
  { ...pg('pages/library#load-failed', 'view', 'error-state'), params: { fail: 'pages.list' } },
  { ...pg('pages#empty', 'view', 'empty-state'), scenario: 'empty' },
  // The paint studio sample: the Pages kit's slider (`.yc-range`, Brush size/Opacity) — shown when
  // the kit took the app's slider look (submit-ticket-6#ST6-Q1).
  pg('pages/page/page-paint', 'view'),
  // The focused view a pinned button opens (the paint studio is pinned).
  pg('pages/focus/page-paint', 'view'),
  // The Pages style kit's own pieces on one showcase page (fixtures/kit-pieces-page.ts): status pills,
  // notices with Details, loading, the full-screen error, switches, search + filter chips, fold rows,
  // the inner box, the chip row, the scroll fade. At phone width its sections fold, the first open;
  // the two `#phone-…` states open another section first.
  { ...pg('pages/page/page-kit-pieces', 'view', 'kit'), params: { pagesKit: '1' } },
  // The page kit's dropdown OPEN (page-kit.ts PAGE_KIT_JS): the app's own menu look instead of the
  // browser's white list, with its foot action ("Add another meal…") behind the tapered line.
  // WHY on the kit page: it moved here when the Week planner sample was removed (2026-10-16).
  { ...pg('pages/page/page-kit-pieces#menu-open', 'view', 'kit'), params: { pagesKit: '1', pagesMenu: 'kind' },
    escapeStepsBack: 'the first Escape closes the open dropdown list inside the page (as the browser list did), so the app stays on the page' },
  { ...pg('pages/focus/page-kit-pieces#phone', 'view', 'kit', 'narrow'), params: { pagesKit: '1' }, viewport: PHONE },
  { ...pg('pages/focus/page-kit-pieces#phone-controls', 'view', 'kit', 'narrow'), params: { pagesKit: 'controls' }, viewport: PHONE },
  { ...pg('pages/focus/page-kit-pieces#phone-layout', 'view', 'kit', 'narrow'), params: { pagesKit: 'layout' }, viewport: PHONE },
  // Finance dashboard mockup (design stage, 2026-10-05).
  pg('pages/page/page-money', 'view', 'money'),
  // The page's assistant beside Money, floating over the page, open and hidden (pages-finish step 3, round 3),
  // holding a conversation about the page (fixtures/bubbles/page-money-cc.jsonl). Hidden, on a computer, is
  // pages/page/page-money itself: every page now shows the round chat button.
  { ...pg('pages/page/page-money#chat-float', 'view', 'money', 'page-chat'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc' } },
  { ...pg('pages/focus/page-money#chat-phone', 'view', 'money', 'page-chat', 'narrow'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc' }, viewport: PHONE },
  // The Undo round (pages-finish step 3): the page's earlier versions, opened from the chat's header (Destin's pick).
  { ...pg('pages/page/page-money#chat-versions', 'view', 'money', 'page-chat'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc', pageVersions: 'open' } },
  { ...pg('pages/focus/page-money#chat-phone-versions', 'view', 'money', 'page-chat', 'narrow'), params: { pageChat: 'open', seed: 'bubbles-page-money-cc', pageVersions: 'open' }, viewport: PHONE },
  { ...pg('pages/focus/page-money#chat-phone-closed', 'view', 'money', 'page-chat', 'narrow'), params: { pageChat: 'closed', seed: 'bubbles-page-money-cc' }, viewport: PHONE },
  // WHY: public-demo screenshots must use the site's fictional data and pinned-page
  // focused host, not the internal practice library's personal-shaped fixtures.
  { ...pg('pages/focus/page-home#site', 'view', 'site'), scenario: 'site' },
  { ...pg('pages/focus/page-money#site', 'view', 'site'), scenario: 'site' },
  { ...pg('pages/focus/page-home#site-phone', 'view', 'site', 'narrow'), scenario: 'site', viewport: PHONE },
  { ...pg('pages/focus/page-money#site-phone', 'view', 'site', 'narrow'), scenario: 'site', viewport: PHONE },
  // The theme's wallpaper through a page in the newer 'float' chrome style (shoot with a wallpaper theme: --themes halftone-dimension).
  { ...pg('pages/page/page-kit-pieces#float', 'view', 'kit'), params: { chrome: 'float', pagesKit: '1' } },
  // Approval states, one fixture page each.
  pg('pages/page/page-weather', 'view', 'approval'),
  pg('pages/page/page-task-board', 'view', 'approval'),
  { ...pg('pages/page/page-task-board#phone-keys', 'view', 'approval'), params: { pagesPhone: '1' } },
  pg('pages/page/page-headlines', 'view', 'approval'),
  pg('pages/page/page-link-reader', 'view', 'approval'),
  // Page start session (spec 2026-10-14): the new-conversation line on the card.
  pg('pages/page/page-weekly-briefing', 'view', 'approval'),
  // Pages read chats and run a program (spec 2026-10-16).
  pg('pages/page/page-work-board', 'view', 'approval'),
  pg('pages/page/page-project-chats', 'view', 'approval'),
  // Home-device deck (2026-10-01): a device line, with its address box.
  pg('pages/page/page-home', 'view', 'approval'),
  { ...pg('pages/page/page-home#key', 'view', 'approval'), params: { pagesStep: 'keys' } },
  { ...pg('pages/page/page-home#refused', 'view', 'approval', 'error-state'), params: { pagesHome: 'refused' } },
  { ...pg('pages/page/page-home#connected', 'view'), params: { pagesHome: 'connected' } },
  { ...pg('pages/page/page-home#edit', 'view'), params: { pagesHome: 'edit' } },
  // The camera card (spec 2026-10-04): recent events with thumbnails, Watch live; the other camera has none yet.
  { ...pg('pages/page/page-home#camera', 'view'), params: { pagesHome: 'camera' } },
  // The camera card with events that have no recording (the owner's newer Nest cameras): plain icon rows among the recordings.
  { ...pg('pages/page/page-home#camera-events', 'view'), params: { pagesHome: 'camera-events' } },
  // The Cameras tab while Google refuses live video: the calm "trying again at" state, with Retry.
  { ...pg('pages/page/page-home#camera-limited', 'view'), params: { pagesHome: 'camera-limited' } },
  // The Cameras tab: every camera in a grid, all live at once (pretend video).
  { ...pg('pages/page/page-home#cameras', 'view'), params: { pagesHome: 'view-cameras' } },
  { ...pg('pages/page/page-home#remote', 'view'), params: { pagesHome: 'remote' } },
  // The Media tab with the remote open (the pad, the Back/Home row and the app buttons inside the now-playing box).
  { ...pg('pages/page/page-home#remote-media', 'view'), params: { pagesHome: 'remote-media' } },
  // WHY frameReady on these two (verify.sh "screens open": LOOK-ALIKE between them under load): the Home page starts as
  // "Loading your rooms..." and draws only after its first fetch answers, while the app's own mark shows at once. Two Home
  // screens photographed in that loading state are identical. .mv-tog (the Playing together box) and .glist (the opened
  // speaker list) exist only when the page has drawn the very state each screen is for. A blanket selector for every Home
  // screen was tried and refused: the approval-step and tab screens never draw a card.
  { ...pg('pages/page/page-home#media-group', 'view'), params: { pagesHome: 'media-group' }, frameReady: '.mv-tog' },
  // The Media tab with the remote open on a very wide card (the page's width cap lifted): the app drawer takes the left two thirds with big tiles.
  { ...pg('pages/page/page-home#remote-wide', 'view'), params: { pagesHome: 'remote-wide' } },
  // The connected Home tab with the theme's background showing through (Show theme background, on by
  // default). Only wallpaper themes in a floating style are glass, so shoot it with
  // `--themes halftone-dimension,kuromi-dreamer`; elsewhere it matches #connected by design.
  { ...pg('pages/page/page-home#see-through', 'view'), params: { pagesHome: 'connected' }, sameAs: { name: 'pages/page/page-home#connected', why: 'see-through is on by default, so the connected view already shows it; this name exists to be shot in a wallpaper theme' } },
  { ...pg('pages/page/page-home#group', 'view'), params: { pagesHome: 'group' }, frameReady: '.glist' },
  { ...pg('pages/page/page-home#device', 'view'), params: { pagesHome: 'device' } },
  { ...pg('pages/page/page-home#activity', 'view'), params: { pagesHome: 'view-activity' } },
  { ...pg('pages/page/page-home#lights', 'view'), params: { pagesHome: 'view-lights' } },
  // `#lights` shows Destin's Room unfolded (cards start closed); `#lights-colour` adds the floating colour panel on its desk backlight.
  { ...pg('pages/page/page-home#lights-colour', 'view'), params: { pagesHome: 'lights-colour' } },
  { ...pg('pages/page/page-home#media', 'view'), params: { pagesHome: 'view-media' } },
  { ...pg('pages/page/page-home#climate', 'view'), params: { pagesHome: 'view-climate' } },
  // The thermostat dial with the room at the dial's two ends (and Auto), on the Home tab's narrow card and on the Climate tab: where "Now 79" goes.
  { ...pg('pages/page/page-home#thermo-cold', 'view'), params: { pagesHome: 'thermo-50' } },
  { ...pg('pages/page/page-home#thermo-hot', 'view'), params: { pagesHome: 'thermo-90' } },
  { ...pg('pages/page/page-home#thermo-auto', 'view'), params: { pagesHome: 'thermo-79-auto' } },
  { ...pg('pages/page/page-home#thermo-cold-climate', 'view'), params: { pagesHome: 'thermo-50-climate' } },
  { ...pg('pages/page/page-home#thermo-hot-climate', 'view'), params: { pagesHome: 'thermo-90-climate' } },
  { ...pg('pages/page/page-home#thermo-auto-climate', 'view'), params: { pagesHome: 'thermo-79-climate-auto' } },
  { ...pg('pages/page/page-home#problems', 'view', 'error-state'), params: { pagesHome: 'view-problems' } },
  { ...pg('pages/page/page-home#settings', 'view'), params: { pagesHome: 'settings' } },
  { ...pg('pages/page/page-home#chips-pills', 'view'), params: { pagesHome: 'chips-pills' }, frameReady: '.pills' },
  { ...pg('pages/page/page-home#chips-sentence', 'view'), params: { pagesHome: 'chips-sentence' }, frameReady: '.glance' },
  { ...pg('pages/page/page-home#chips-tiles', 'view'), params: { pagesHome: 'chips-tiles' }, frameReady: '.tiles2' },
  // Redesign options, one screen each (fixtures/home-variants/), listed from the registry so
  // a helper adding an option never edits this file.
  ...homeVariantEntries().map(([k, v]) => ({ ...pg(`pages/page/page-home#v-${k}`, 'view', 'redesign'), params: { pagesHome: `v-${k}` }, ...(v.sameAs ? { sameAs: v.sameAs } : {}) })),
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
  // Office (built in, design stage). Documents need the editor add-on served on
  // 127.0.0.1:4717 — fixtures/office.ts says how.
  pg('office/home', 'view', 'office'),
  // Home's row actions, search and "Show all" (card #143, design stage): the first Recent row's
  // menu open, the first row renaming, a search typed, and the project list shown in full.
  { ...pg('office/home#menu', 'view', 'office'), params: { officeHome: 'menu' } },
  { ...pg('office/rename', 'dialog', 'office'), params: { officeHome: 'rename' } },
  { ...pg('office/home#search', 'view', 'office'), params: { officeHome: 'search' } },
  { ...pg('office/home#hover', 'view', 'office'), params: { officeHome: 'hover' } },
  // Tall enough that the project list's foot — its "Show all" — is in the picture.
  { ...pg('office/home#show-all', 'view', 'office'), viewport: { width: 1440, height: 1500 } },
  { ...pg('office/first-run', 'view', 'office', 'empty-state'), scenario: 'empty' },
  pg('office/document', 'view', 'office'),
  pg('office/spreadsheet', 'view', 'office'),
  pg('office/presentation', 'view', 'office'),
  // Office's comments panel, restyled like the app's comment cards (finish plan Task 6).
  pg('office/document-comments', 'view', 'office'),
  pg('office/spreadsheet-comments', 'view', 'office'),
  pg('office/versions', 'dialog', 'office'),
  // Pages sharing, design stage (sharing deck, 2026-12-08): drawn alternatives per screen, chosen by the
  // workbench switch `pagesSharing=<design>:<state>` (components/pages/sharing/). Sample data only.
  ...SHARING,
  ...R2,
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
  // At phone size.
  { ...pg('pages#phone', 'view', 'narrow'), viewport: PHONE },
  { ...pg('pages/library#phone', 'view', 'narrow'), viewport: PHONE },
];

// WHY every Home screen that runs the page waits for it to be drawn (verify.sh "screens open", LOOK-ALIKE under load: first
// #media-group = #group, then #remote = #device): the Home page starts as "Loading your rooms..." (a `.fx-bulbs` inside
// `#rooms`) and draws its rooms only after its first fetch answers, while the app's own mark shows at once. Two Home screens
// photographed in that loading state are identical. `#rooms` without the bulbs is the floor for every one of them; a screen
// whose state needs more names that thing itself (frameReady above), which wins. Screens that do not run the page (the
// approval step, `refused`) have no `pagesHome` state and are left alone, so they never wait for a frame that is not there.
const HOME_LOADED = '#rooms:not(:has(.fx-bulbs))';
export const PAGES: readonly ScreenEntry[] = PAGES_LIST.map((s) => (
  s.params?.pagesHome && s.params.pagesHome !== 'refused' && !s.frameReady ? { ...s, frameReady: HOME_LOADED } : s
));
