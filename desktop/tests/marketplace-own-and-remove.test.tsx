// @vitest-environment jsdom
// Removing is confirmed in the app (never the system box), an installed item says where it went, your own skill shows
// what it says, and a plugin keeps its Marketplace name.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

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
vi.mock('../src/renderer/components/marketplace/LikeButton', () => ({ default: () => null }));
vi.mock('../src/renderer/components/marketplace/CapabilityList', () => ({ CapabilityList: () => null, capabilityLine: () => null }));
import MarketplaceDetailOverlay from '../src/renderer/components/marketplace/MarketplaceDetailOverlay';
import { withStoreNames } from '../src/renderer/components/marketplace/store-names';

const inbox = { id: 'claudes-inbox', displayName: 'Inbox', description: '', type: 'plugin', sourceType: 'local' };
const row = { id: 'claudes-inbox:claudes-inbox', pluginName: 'claudes-inbox', displayName: 'Claudes Inbox', description: '', type: 'plugin', source: 'plugin', visibility: 'published' };
const mine = { id: 'weekly', displayName: 'Weekly', description: '', type: 'plugin', source: 'self', visibility: 'private', prompt: '/weekly', skillDir: '/home/u/.claude/skills/weekly' };
const uninstallSkill = vi.fn(async () => {});
const uninstallTheme = vi.fn(async () => {});

beforeEach(() => {
  (window as any).claude = { marketplace: { readComponent: vi.fn(async () => ({ content: '---\nname: Weekly\n---\nList what I did this week.' })) } };
  uninstallSkill.mockClear();
  uninstallTheme.mockClear();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  mp = {
    skillEntries: [inbox], installedSkills: [row, mine], favorites: [], themeFavorites: [],
    themeEntries: [{ slug: 't', name: 'Sunset', installed: true }],
    packages: {}, installingIds: new Set(), installOps: new Map(), installError: new Map(), updateAvailable: {},
    uninstallSkill, uninstallTheme, installSkill: vi.fn(), dismissInstallError: () => {}, setFavorite: vi.fn(),
  };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const open = (target: any) => render(<MarketplaceDetailOverlay target={target} onClose={() => {}} />);

describe('removing', () => {
  it.each([
    [{ kind: 'skill', id: 'claudes-inbox' }, uninstallSkill, 'Uninstall'],
    [{ kind: 'theme', slug: 't' }, uninstallTheme, 'Uninstall'],
  ])('asks in the app first', (target, remove, label) => {
    open(target);
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(window.confirm).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: label }));
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('the question', () => {
  it('does not follow you to another item', () => {
    const view = open({ kind: 'skill', id: 'claudes-inbox' });
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall' }));
    view.rerender(<MarketplaceDetailOverlay target={{ kind: 'skill', id: 'weekly' }} onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(uninstallSkill).not.toHaveBeenCalled();
  });
  it('a browser, which is not sent files, gets a sentence instead of a retry', async () => {
    (window as any).claude.marketplace.readComponent = vi.fn(async () => { throw new Error('remote-unsupported: marketplace:read-component'); });
    open({ kind: 'skill', id: 'weekly' });
    expect(await screen.findByText(/in the app on your computer/)).toBeInTheDocument();
  });
});

describe('after installing', () => {
  it('says where it is', () => {
    open({ kind: 'skill', id: 'claudes-inbox' });
    expect(screen.getByText(/Browse skills beside the message box/)).toBeInTheDocument();
  });
});

describe('your own skill', () => {
  it('shows what it says and offers to change it', async () => {
    const asked = vi.fn();
    window.addEventListener('youcoded:ask-in-new-session', (e) => asked((e as CustomEvent).detail), { once: true });
    open({ kind: 'skill', id: 'weekly' });
    expect(await screen.findByText('List what I did this week.')).toBeInTheDocument();
    expect(screen.queryByText('name: Weekly')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ask the assistant to change it' }));
    expect(asked.mock.calls[0][0].initialInput).toContain('"Weekly"');
  });
});

describe('names', () => {
  it('a plugin keeps its Marketplace name; its other skills and yours keep theirs', () => {
    const other = { ...row, id: 'claudes-inbox:triage', displayName: 'Triage' };
    expect(withStoreNames([row, other, mine] as any, [inbox] as any).map((s) => s.displayName)).toEqual(['Inbox', 'Triage', 'Weekly']);
  });
});
