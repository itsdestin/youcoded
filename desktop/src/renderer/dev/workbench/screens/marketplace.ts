// The marketplace and the library: tabs, a search, every kind of detail page (fixture items
// named in MarketplaceScreen's SHOOT_DETAIL_IDS), plus the brand-new-install empty state.
import type { ScreenEntry } from './types';

const mp = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['marketplace', ...tags] });

export const MARKETPLACE: readonly ScreenEntry[] = [
  mp('marketplace/skills', 'view'),
  mp('marketplace/themes', 'view'),
  // Destin N4: a refresh fails while the first list is still on screen.
  { ...mp('marketplace/refresh-failed', 'view', 'error-state'), params: { mpRefresh: 'fail' }, mark: 'marketplace/skills', waitMs: 2500, newIn: 'after' as const },
  { ...mp('marketplace/skills#counts-failed', 'view', 'error-state'), params: { statsFail: '1' } },
  mp('marketplace/search', 'view'),
  mp('marketplace/detail', 'dialog'),
  // The account chip's small menu, opened by clicking the chip (signed in as the practice "you").
  { ...mp('marketplace/skills#account-menu', 'view'), params: { signedIn: '1' }, open: ['Signed in as @you'] },
  // One screen per kind of detail page (2026-10-04 redesign): a bundle with what's inside
  // it, a skill that came in a bundle, an item the automatic check flagged, a listing that
  // cannot be installed from here, a theme not installed yet, and an integration.
  mp('marketplace/detail/bundle', 'dialog'),
  mp('marketplace/detail/member', 'dialog'),
  mp('marketplace/detail/caution', 'dialog'),
  mp('marketplace/detail/connection', 'dialog'),
  // Plugin off-switch: an installed plugin YouCoded turned off, on its detail page and on its Library card.
  { ...mp('marketplace/detail/turned-off', 'dialog'), params: { turnedOff: '1' } },
  { ...mp('marketplace/detail/turned-off#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 }, params: { turnedOff: '1' } },
  { ...mp('library#plugin-turned-off', 'view'), mark: 'library', params: { turnedOff: '1' } },
  { ...mp('library#plugin-turned-off-phone', 'view', 'narrow'), mark: 'library', viewport: { width: 390, height: 844 }, params: { turnedOff: '1' } },
  mp('marketplace/theme-detail', 'dialog'),
  mp('marketplace/theme-detail/not-installed', 'dialog'),
  // A built-in theme (ships in the app): Apply only.
  { ...mp('marketplace/theme-detail/builtin', 'dialog'), newIn: 'after' },
  mp('marketplace/integration-detail', 'dialog'),
  // A failed install: one sentence and Try again in one notice, the reason under Details (small-fixes-1).
  { ...mp('marketplace/integration-detail#failed', 'dialog', 'error-state'), params: { integration: 'failed' } },
  // The same pages at phone width and in a small window — they must fit and resize.
  { ...mp('marketplace/detail#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  { ...mp('marketplace/theme-detail#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  { ...mp('marketplace/detail#small', 'dialog'), viewport: { width: 640, height: 480 } },
  { ...mp('marketplace/theme-detail/not-installed#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  // States the practice backend can now play (mock-shim ?install= / ?mpUpdate= / ?liked=):
  // `/install` presses Install on an item that is not installed.
  mp('marketplace/detail/install', 'dialog'),
  { ...mp('marketplace/detail/install#failed', 'dialog', 'error-state'), params: { install: 'fail' } },
  // The same, photographed 8 seconds after the failure: the reason must still be on screen.
  { ...mp('marketplace/detail/install#failed-later', 'dialog', 'error-state'), params: { install: 'fail' }, waitMs: 8000 },
  // Phone-width Marketplace grid: the compact cards' chip rows.
  { ...mp('marketplace/skills#phone', 'view', 'narrow'), viewport: { width: 390, height: 844 } },
  // The tab bar raised over Marketplace (phone-page-surface review, 2026-12-14).
  { ...mp('marketplace/skills#phone-raised', 'view', 'narrow'), viewport: { width: 390, height: 844 }, open: ['Show games and pinned pages'], newIn: 'after' as const, mark: 'marketplace', escapeStepsBack: 'Back or Escape lowers the tab bar\'s drawer first; the screen stays' },
  { ...mp('marketplace/detail/install#slow', 'dialog'), params: { install: 'slow' } },
  { ...mp('marketplace/detail#update', 'dialog'), params: { mpUpdate: '1' } },
  mp('marketplace/theme-detail/install', 'dialog'),
  { ...mp('marketplace/theme-detail/install#failed', 'dialog', 'error-state'), params: { install: 'fail' } },
  { ...mp('marketplace/theme-detail#update', 'dialog'), params: { mpUpdate: '1' } },
  { ...mp('marketplace/theme-detail#liked', 'dialog'), params: { liked: '1' } },
  // Share/publish sheets — App.tsx owns their id state; both open on the same
  // fixture items marketplace/detail and marketplace/theme-detail use.
  mp('marketplace/share', 'dialog'),
  mp('marketplace/theme-share', 'dialog'),
  // Nothing installed and the registry unreachable.
  { ...mp('marketplace#empty', 'view', 'empty-state'), params: { marketplace: 'empty' } },
  mp('library/themes', 'view'),
  { ...mp('library#empty', 'view', 'empty-state'), params: { marketplace: 'empty' } },
  { ...mp('library#load-failed', 'view', 'error-state'), params: { fail: 'skills.list' } },
  // Card #134 batch 2: the update check refused — the Library says so instead of every Update badge vanishing.
  { ...mp('library#update-check-failed', 'view', 'error-state'), params: { fail: 'marketplace.getPackages' } },
  // Nothing loaded at all: the full-screen error (gt-r1#B-3).
  { ...mp('marketplace#load-failed', 'view', 'error-state'), params: { marketplace: 'empty', fail: 'skills.list' } },
  { ...mp('library/themes#load-failed', 'view', 'error-state'), params: { fail: 'theme.marketplace.list' } },
];
