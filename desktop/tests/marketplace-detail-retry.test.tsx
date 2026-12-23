// @vitest-environment jsdom
// "Try again" after a failed install repeats the press that failed: retrying "Install just this" must never
// install the whole bundle, and a failed "Install the rest" must be said on the page.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

const bundle = { id: 'kit', displayName: 'Kit', description: '', type: 'plugin', sourceType: 'local' };
const part = {
  id: 'kit/a', displayName: 'Part A', description: '', type: 'plugin', sourceType: 'local',
  catalog: { itemType: 'skill', partOf: { id: 'kit', displayName: 'Kit' }, scan: { status: 'checked' }, origin: { tier: 'youcoded' } },
};
const installSkill = vi.fn(async () => {});
let mp: any;

vi.mock('../src/renderer/state/marketplace-context', () => ({
  useMarketplace: () => mp,
  installTrackingKey: (type: string, id: string) => `${type}:${id}`,
}));
vi.mock('../src/renderer/state/marketplace-stats-context', () => ({ useMarketplaceStats: () => ({ plugins: {}, themes: {} }) }));
vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => ({ theme: 'x', setTheme: () => {} }) }));
vi.mock('../src/renderer/components/marketplace/FeedbackSection', () => ({ default: () => null }));
vi.mock('../src/renderer/components/marketplace/ReportItemButton', () => ({ default: () => null }));
vi.mock('../src/renderer/components/marketplace/ListButton', () => ({ default: () => null }));
vi.mock('../src/renderer/components/marketplace/CapabilityList', () => ({ CapabilityList: () => null, capabilityLine: () => null }));
import MarketplaceDetailOverlay from '../src/renderer/components/marketplace/MarketplaceDetailOverlay';

const failed = (key: string, extra: object) => new Map([[key, { op: 'install', message: 'disk full', at: 1, ...extra }]]);

beforeEach(() => {
  (window as any).claude = {};
  installSkill.mockClear();
  mp = {
    skillEntries: [bundle, part], installedSkills: [], themeEntries: [], favorites: [], themeFavorites: [],
    packages: {}, installingIds: new Set(), installOps: new Map(), installError: new Map(), updateAvailable: {},
    installSkill, uninstallSkill: vi.fn(), dismissInstallError: () => {}, setFavorite: vi.fn(),
  };
});
afterEach(cleanup);

const open = (id: string) => render(<MarketplaceDetailOverlay target={{ kind: 'skill', id }} onClose={() => {}} />);

describe('uninstalling something the Marketplace does not list', () => {
  it('closes its popup instead of leaving an empty one', async () => {
    mp.installedSkills = [{ ...bundle, id: 'own-skill' }];
    mp.uninstallSkill = vi.fn(async () => {});
    const onClose = vi.fn();
    render(<MarketplaceDetailOverlay target={{ kind: 'skill', id: 'own-skill' }} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall' }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('keeps the page of a listed item open', async () => {
    mp.installedSkills = [{ id: 'kit' }];
    mp.uninstallSkill = vi.fn(async () => {});
    const onClose = vi.fn();
    render(<MarketplaceDetailOverlay target={{ kind: 'skill', id: 'kit' }} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('retrying a failed install', () => {
  it('installs just the part again, not all of its bundle', () => {
    mp.installError = failed('skill:kit', { part: 'skill:a' });
    open('kit/a');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(installSkill.mock.calls).toEqual([['kit', 'skill:a']]);
  });

  it('does not put one part\'s failure on another part or on the bundle', () => {
    mp.skillEntries = [bundle, part, { ...part, id: 'kit/b', displayName: 'Part B' }];
    mp.installError = failed('skill:kit', { part: 'skill:a' });
    for (const id of ['kit/b', 'kit']) {
      open(id);
      expect(screen.queryByText(/couldn.t be installed/)).toBeNull();
      cleanup();
    }
  });

  it('says "Install the rest" failed, and retries the rest', () => {
    mp.installedSkills = [{ id: 'kit' }];
    mp.packages = { kit: { parts: ['skill:a'] } };
    mp.installError = failed('skill:kit', { part: '*' });
    open('kit');
    expect(screen.getByText(/couldn.t be installed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(installSkill.mock.calls).toEqual([['kit', '*']]);
  });
});
