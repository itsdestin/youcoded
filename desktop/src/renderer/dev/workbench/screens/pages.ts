// Pages: the view, open pages (fixtures/pages.ts), the library and dialogs. Connection pages open on their
// approval step.
import type { ScreenEntry } from './types';

const pg = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['pages', ...tags] });
const PHONE = { width: 390, height: 844 };
const PICK_AGY: NonNullable<ScreenEntry['open']> = ['Model', { do: 'click', target: { role: 'button', labelStarts: 'Gemini 4 Neon' } }];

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
  pg('pages/page/page-money', 'view', 'money'),
  // Public-demo shots use the site's fictional data.
  { ...pg('pages/focus/page-home#site', 'view', 'site'), scenario: 'site', frameReady: '.room' },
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
  pg('pages/page/page-home', 'view', 'approval'),
  { ...pg('pages/page/page-home#key', 'view', 'approval'), params: { pagesStep: 'keys' } },
  { ...pg('pages/page/page-home#refused', 'view', 'approval', 'error-state'), params: { pagesHome: 'refused' } },
  { ...pg('pages/page/page-home#connected', 'view'), params: { pagesHome: 'connected' }, frameReady: '.room' },
  pg('pages/page/page-analytics', 'view', 'approval'),
  pg('pages/page/page-trip-board', 'view', 'approval', 'error-state'),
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
  pg('pages/library', 'view'),
  pg('pages/library/connections', 'dialog'),
  pg('pages/library/edit', 'dialog'),
  pg('pages/create', 'dialog'),
  { ...pg('pages/create#antigravity', 'dialog'), open: PICK_AGY, newIn: 'after' as const },
  { ...pg('pages/create#antigravity-signed-out', 'dialog', 'sign-in', 'error-state'), params: { antigravity: 'signed-out' }, open: [...PICK_AGY, 'Create session'], newIn: 'after' as const },
  { ...pg('pages/create#antigravity-signing-in', 'dialog', 'sign-in'), params: { antigravity: 'signed-out', signIn: 'waiting' }, open: [...PICK_AGY, 'Create session', 'Sign in with Google'], newIn: 'after' as const },
  { ...pg('pages/create#antigravity-not-installed', 'dialog', 'error-state'), params: { antigravity: 'not-installed' }, open: [...PICK_AGY, 'Create session'], newIn: 'after' as const },
  { ...pg('pages#phone', 'view', 'narrow'), viewport: PHONE },
  { ...pg('pages/library#phone', 'view', 'narrow'), viewport: PHONE },
];
