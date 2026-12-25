// Marketplace and Library (items named in MarketplaceScreen's SHOOT_DETAIL_IDS).
import type { ScreenEntry } from './types';

const mp = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['marketplace', ...tags] });

export const MARKETPLACE: readonly ScreenEntry[] = [
  { ...mp('marketplace/skills', 'view'), escapeStepsBack: 'the first Escape clears the search or filter and stays in the Marketplace' },
  { ...mp('marketplace/themes', 'view'), escapeStepsBack: 'the first Escape clears the search or filter and stays in the Marketplace' },
  { ...mp('marketplace/refresh-failed', 'view', 'error-state'), params: { mpRefresh: 'fail' }, mark: 'marketplace/skills', waitMs: 2500, escapeStepsBack: 'the first Escape clears the search or filter and stays in the Marketplace' },
  { ...mp('marketplace/skills#counts-failed', 'view', 'error-state'), params: { statsFail: '1' }, escapeStepsBack: 'the first Escape clears the search or filter and stays in the Marketplace' },
  { ...mp('marketplace/search', 'view'), escapeStepsBack: 'the first Escape clears the search or filter and stays in the Marketplace' },
  mp('marketplace/pages', 'view'),
  { ...mp('marketplace/pages#none', 'view'), params: { pagesMarket: 'none' }, mark: 'marketplace' },
  { ...mp('marketplace/pages#phone', 'view', 'narrow'), viewport: { width: 390, height: 844 } },
  mp('marketplace/pages/detail', 'dialog'),
  mp('marketplace/detail', 'dialog'),
  { ...mp('marketplace/skills#account-menu', 'view'), params: { signedIn: '1' }, open: ['Signed in as @you'] },
  // One screen per kind of detail page.
  mp('marketplace/detail/bundle', 'dialog'),
  mp('marketplace/detail/member', 'dialog'),
  mp('marketplace/detail/caution', 'dialog'),
  mp('marketplace/detail/connection', 'dialog'),
  { ...mp('marketplace/detail/turned-off', 'dialog'), params: { turnedOff: '1' } },
  { ...mp('marketplace/detail/turned-off#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 }, params: { turnedOff: '1' } },
  { ...mp('library#plugin-turned-off', 'view'), mark: 'library', params: { turnedOff: '1' } },
  { ...mp('library#plugin-turned-off-phone', 'view', 'narrow'), mark: 'library', viewport: { width: 390, height: 844 }, params: { turnedOff: '1' } },
  mp('marketplace/theme-detail', 'dialog'),
  mp('marketplace/theme-detail/not-installed', 'dialog'),
  // A built-in theme (ships in the app): Apply only.
  { ...mp('marketplace/theme-detail/builtin', 'dialog') },
  mp('marketplace/integration-detail', 'dialog'),
  { ...mp('marketplace/integration-detail#failed', 'dialog', 'error-state'), params: { integration: 'failed' } },
  { ...mp('marketplace/detail#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  { ...mp('marketplace/theme-detail#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  { ...mp('marketplace/detail#small', 'dialog'), viewport: { width: 640, height: 480 } },
  { ...mp('marketplace/theme-detail/not-installed#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  // `/install` presses Install (mock switches ?install= / ?mpUpdate= / ?liked=).
  mp('marketplace/detail/install', 'dialog'),
  { ...mp('marketplace/detail/install#failed', 'dialog', 'error-state'), params: { install: 'fail' } },
  // 8 seconds after the failure the reason must still show.
  { ...mp('marketplace/detail/install#failed-later', 'dialog', 'error-state'), params: { install: 'fail' }, waitMs: 8000 },
  { ...mp('marketplace/skills#phone', 'view', 'narrow'), viewport: { width: 390, height: 844 }, escapeStepsBack: 'the first Escape clears the search or filter and stays in the Marketplace' },
  { ...mp('marketplace/skills#phone-raised', 'view', 'narrow'), viewport: { width: 390, height: 844 }, open: ['Show games and pinned pages'], mark: 'marketplace', escapeStepsBack: 'Back or Escape lowers the tab bar\'s drawer first; the screen stays' },
  { ...mp('marketplace/detail/install#slow', 'dialog'), params: { install: 'slow' } },
  { ...mp('marketplace/detail#update', 'dialog'), params: { mpUpdate: '1' }, sameAs: { name: 'marketplace/detail', why: 'Civic Report is already behind its listing in the practice data, so the plain detail offers Update' } },
  mp('marketplace/theme-detail/install', 'dialog'),
  { ...mp('marketplace/theme-detail/install#failed', 'dialog', 'error-state'), params: { install: 'fail' } },
  { ...mp('marketplace/theme-detail#update', 'dialog'), params: { mpUpdate: '1' } },
  { ...mp('marketplace/theme-detail#liked', 'dialog'), params: { liked: '1' } },
  // App.tsx owns the share/publish sheets' id state.
  mp('marketplace/share', 'dialog'),
  mp('marketplace/theme-share', 'dialog'),
  { ...mp('marketplace#empty', 'view', 'empty-state'), params: { marketplace: 'empty' } },
  mp('library/themes', 'view'),
  { ...mp('library#empty', 'view', 'empty-state'), params: { marketplace: 'empty' } },
  { ...mp('library#load-failed', 'view', 'error-state'), params: { fail: 'skills.list' } },
  { ...mp('library#update-check-failed', 'view', 'error-state'), params: { fail: 'marketplace.getPackages' } },
  { ...mp('marketplace#load-failed', 'view', 'error-state'), params: { marketplace: 'empty', fail: 'skills.list' } },
  { ...mp('library/themes#load-failed', 'view', 'error-state'), params: { fail: 'theme.marketplace.list' } },
];
