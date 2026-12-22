// Pages: the view, pages open in it (fixture ids, dev/workbench/fixtures/pages.ts), the
// focused view a pinned button opens, the library over it, and its dialogs. The
// connection pages open on their approval step — nothing in a page runs before a yes.
import type { ScreenEntry } from './types';

const pg = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['pages', ...tags] });
const PHONE = { width: 390, height: 844 };
const PICK_AGY: NonNullable<ScreenEntry['open']> = ['Model', { do: 'click', target: { role: 'button', labelStarts: 'Gemini 4 Neon' } }];

export const PAGES: readonly ScreenEntry[] = [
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
    // WHY the keyboard mark and not just the list: an Escape goes to the page only once the keyboard is really in its frame, and only the frame
    // itself knows that (the app calls the frame focused a moment sooner). On a busy computer the check's Escape fell in between and closed the
    // page instead. WHY a mark and not `:focus`: that also depends on the browser tab having the focus (kit-pieces-page.ts sets the mark).
    frameReady: 'body:has(.yc-menu[role="listbox"]) #k-meal[data-has-keyboard]',
    escapeStepsBack: 'the first Escape closes the open dropdown list inside the page (as the browser list did), so the app stays on the page' },
  { ...pg('pages/focus/page-kit-pieces#phone', 'view', 'kit', 'narrow'), params: { pagesKit: '1' }, viewport: PHONE },
  { ...pg('pages/focus/page-kit-pieces#phone-controls', 'view', 'kit', 'narrow'), params: { pagesKit: 'controls' }, viewport: PHONE },
  { ...pg('pages/focus/page-kit-pieces#phone-layout', 'view', 'kit', 'narrow'), params: { pagesKit: 'layout' }, viewport: PHONE },
  // Finance dashboard mockup (design stage, 2026-10-05).
  pg('pages/page/page-money', 'view', 'money'),
  // WHY: public-demo screenshots must use the site's fictional data and pinned-page
  // focused host, not the internal practice library's personal-shaped fixtures.
  { ...pg('pages/focus/page-home#site', 'view', 'site'), scenario: 'site', frameReady: '.room' },
  { ...pg('pages/focus/page-money#site', 'view', 'site'), scenario: 'site' },
  { ...pg('pages/focus/page-home#site-phone', 'view', 'site', 'narrow'), scenario: 'site', viewport: PHONE, frameReady: '.room' },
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
  { ...pg('pages/page/page-home#connected', 'view'), params: { pagesHome: 'connected' }, frameReady: '.room' },
  pg('pages/page/page-analytics', 'view', 'approval'),
  pg('pages/page/page-trip-board', 'view', 'approval', 'error-state'),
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
  pg('pages/library', 'view'),
  pg('pages/library/connections', 'dialog'),
  pg('pages/library/edit', 'dialog'),
  pg('pages/create', 'dialog'),
  // The shared new-chat form on Antigravity: chosen, refused because nobody is signed in, its browser sign-in open, and not installed.
  { ...pg('pages/create#antigravity', 'dialog'), open: PICK_AGY, newIn: 'after' as const },
  { ...pg('pages/create#antigravity-signed-out', 'dialog', 'sign-in', 'error-state'), params: { antigravity: 'signed-out' }, open: [...PICK_AGY, 'Create session'], newIn: 'after' as const },
  { ...pg('pages/create#antigravity-signing-in', 'dialog', 'sign-in'), params: { antigravity: 'signed-out', signIn: 'waiting' }, open: [...PICK_AGY, 'Create session', 'Sign in with Google'], newIn: 'after' as const },
  { ...pg('pages/create#antigravity-not-installed', 'dialog', 'error-state'), params: { antigravity: 'not-installed' }, open: [...PICK_AGY, 'Create session'], newIn: 'after' as const },
  // At phone size.
  { ...pg('pages#phone', 'view', 'narrow'), viewport: PHONE },
  { ...pg('pages/library#phone', 'view', 'narrow'), viewport: PHONE },
];
