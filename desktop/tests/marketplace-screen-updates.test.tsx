// @vitest-environment jsdom
// The listing page keeps its Update button while the update runs, so the question it may ask and its
// error are not thrown away; and search results mark Update and installed themes like the rails do.
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, fireEvent, screen, waitFor, within } from '@testing-library/react';

vi.mock('../src/renderer/state/marketplace-stats-context', () => {
  const stats = { loading: false, plugins: {}, themes: {}, error: null, refresh: () => {}, applyThumbs: () => {}, ensureLoaded: () => {} };
  return { MarketplaceStatsProvider: ({ children }: { children: React.ReactNode }) => children, useMarketplaceStats: () => stats };
});

import MarketplaceScreen from '../src/renderer/components/marketplace/MarketplaceScreen';
import { MarketplaceProvider } from '../src/renderer/state/marketplace-context';
import { MarketplaceStatsProvider } from '../src/renderer/state/marketplace-stats-context';
import { AccountProvider } from '../src/renderer/state/account-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { resetUpdatesForTests } from '../src/renderer/state/updates-store';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';

const listing = {
  id: 'civic', displayName: 'Civic Report', description: 'A report on the people who represent you, with sources.',
  tagline: 'Your reps', author: 'T', category: 'productivity', prompt: '/civic', source: 'marketplace', type: 'plugin',
  visibility: 'published', sourceType: 'local', sourceRef: 'civic', version: '2.0.0', components: null, lifeArea: [], tags: [],
};
let empty = false;
let parts: string[] | undefined;
let update: ReturnType<typeof vi.fn>;
let io: ReturnType<typeof installFiringIntersectionObserver>;

beforeEach(() => {
  resetUpdatesForTests();
  empty = false;
  parts = undefined;
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  update = vi.fn(async (_id: string, ok?: boolean) => (ok ? { ok: true } : { ok: false, needsOk: { id: 'civic', name: 'Civic Report', kind: 'skill', abilities: ['Connects to the internet'] } }));
  (window as any).claude = {
    skills: {
      listMarketplace: vi.fn(async () => (empty ? [] : [listing])),
      list: vi.fn(async () => (empty ? [] : [{ ...listing }])),
      getFavorites: vi.fn(async () => []), getFeatured: vi.fn(async () => ({ hero: [], rails: [] })),
      update, getChips: vi.fn(async () => []), getCuratedDefaults: vi.fn(async () => []),
    },
    marketplace: { getPackages: vi.fn(async () => (empty ? {} : { civic: { version: '1.0.0', parts } })) },
    account: { signedIn: vi.fn(async () => false), user: vi.fn(async () => null) },
    theme: { list: vi.fn(async () => []), marketplace: {
      list: vi.fn(async () => (empty ? [] : [{ slug: 'mist', name: 'Meadow Mist', installed: true, description: 'Soft green' }])),
    } },
    appearance: { getFavoriteThemes: vi.fn(async () => []) },
  };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  io = installFiringIntersectionObserver();
});
afterEach(() => { cleanup(); io.restore(); vi.restoreAllMocks(); });

async function renderScreen(initialDetailId?: string) {
  await act(async () => {
    render(
      <AccountProvider pollIntervalMs={10}><SkillProvider><MarketplaceProvider><MarketplaceStatsProvider>
        <ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}>
          <MarketplaceScreen onExit={() => {}} settingsOpen={false} onToggleSettings={() => {}} initialDetailId={initialDetailId} />
        </ArtifactProvider>
      </MarketplaceStatsProvider></MarketplaceProvider></SkillProvider></AccountProvider>,
    );
  });
}

describe('updating from the marketplace', () => {
  it('asks on the listing page before an update that adds an ability', async () => {
    await renderScreen('civic');
    const page = () => within(screen.getByRole('dialog', { name: 'Plugin details' }));
    await waitFor(() => expect(page().getByRole('button', { name: 'Update' })).toBeTruthy());
    await act(async () => { fireEvent.click(page().getByRole('button', { name: 'Update' })); });
    expect(await screen.findByText('Connects to the internet')).toBeTruthy();
  });

  // Pressed on a card, then the listing opened: the page must not offer a second Update, or the
  // other changes to the same folder, while the first is still running.
  it('shows an update already running, and holds the other changes until it ends', async () => {
    parts = ['skills/one'];
    update = vi.fn(() => new Promise(() => {}));
    (window as any).claude.skills.update = update;
    await renderScreen();
    const card = () => document.querySelector('[data-marketplace-card="civic"]') as HTMLElement;
    await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: 'Update' })); });
    await act(async () => { fireEvent.click(card()); });
    const page = within(screen.getByRole('dialog', { name: 'Plugin details' }));
    const running = page.getByRole('button', { name: 'Updating…' }) as HTMLButtonElement;
    expect(running.disabled).toBe(true);
    expect(page.queryByRole('button', { name: 'Update' })).toBeNull();
    expect((page.getByRole('button', { name: 'Uninstall' }) as HTMLButtonElement).disabled).toBe(true);
    expect((page.getByRole('button', { name: 'Install the rest' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows Update on a search result, and marks an installed theme', async () => {
    await renderScreen();
    const search = screen.getByRole('textbox', { name: 'Search the marketplace' });
    await act(async () => { fireEvent.change(search, { target: { value: 'civic' } }); });
    const card = document.querySelector('[data-marketplace-card="civic"]') as HTMLElement;
    expect(within(card).getByRole('button', { name: 'Update' })).toBeTruthy();
    await act(async () => { fireEvent.change(search, { target: { value: 'meadow' } }); });
    const theme = document.querySelector('[data-marketplace-card="theme:mist"]') as HTMLElement;
    expect(within(theme).getByText('Installed')).toBeTruthy();
  });

  it('says so when the store lists nothing, rather than a heading over a blank page', async () => {
    empty = true;
    await renderScreen();
    expect(await screen.findByText('The marketplace has nothing to show right now.')).toBeTruthy();
    expect(screen.queryByText('Explore')).toBeNull();
  });
});
