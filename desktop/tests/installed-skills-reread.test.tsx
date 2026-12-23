// @vitest-environment jsdom
// The built-in skills are fetched after the window has read the installed list (after first setup above all), and
// nothing tells the window: the drawer and the Library must read it again when they open.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen } from '@testing-library/react';
import { useEffect } from 'react';
import LibraryScreen from '../src/renderer/components/library/LibraryScreen';
import { MarketplaceProvider } from '../src/renderer/state/marketplace-context';
import { MarketplaceStatsProvider } from '../src/renderer/state/marketplace-stats-context';
import { SkillProvider, useSkills } from '../src/renderer/state/skill-context';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';

const BUILT_IN = { id: 'page-builder', displayName: 'Create a page', description: '', category: 'other', prompt: '/page-builder', source: 'marketplace', type: 'plugin', visibility: 'published' };

function setupWindowClaude() {
  const have: unknown[] = [];
  const list = vi.fn(async () => [...have]);
  (window as any).claude = {
    skills: {
      list,
      listMarketplace: vi.fn().mockResolvedValue([]),
      getFavorites: vi.fn().mockResolvedValue([]),
      getFeatured: vi.fn().mockResolvedValue({ hero: [], rails: [] }),
      getChips: vi.fn().mockResolvedValue([]),
      getCuratedDefaults: vi.fn().mockResolvedValue([]),
    },
    marketplace: { getPackages: vi.fn().mockResolvedValue({}) },
    account: { signedIn: vi.fn().mockResolvedValue(false) },
    theme: { marketplace: { list: vi.fn().mockResolvedValue([]) } },
    appearance: { getFavoriteThemes: vi.fn().mockResolvedValue([]) },
  };
  return { install: () => have.push(BUILT_IN), list };
}

afterEach(() => {
  cleanup();
  delete (window as any).claude;
});

describe('a skill installed after the window read the list', () => {
  it('is there when the drawer opens', async () => {
    const api = setupWindowClaude();
    function Drawer({ open }: { open: boolean }) {
      const { drawerSkills, refreshCommands } = useSkills();
      useEffect(() => { if (open) refreshCommands(); }, [open, refreshCommands]);
      return <ul>{drawerSkills.map((s) => <li key={s.id}>{s.id}</li>)}</ul>;
    }
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<SkillProvider><Drawer open={false} /></SkillProvider>); });
    api.install();
    await act(async () => { view.rerender(<SkillProvider><Drawer open /></SkillProvider>); });
    expect(screen.getByText('page-builder')).toBeInTheDocument();
  });

  it('is there when the Library opens', async () => {
    const api = setupWindowClaude();
    const tree = (open: boolean) => (
      <SkillProvider>
        <MarketplaceProvider>
          <MarketplaceStatsProvider>
            <ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}>
              {open ? <LibraryScreen onExit={() => {}} settingsOpen={false} onToggleSettings={() => {}} onOpenMarketplace={() => {}} /> : null}
            </ArtifactProvider>
          </MarketplaceStatsProvider>
        </MarketplaceProvider>
      </SkillProvider>
    );
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(tree(false)); });
    api.install();
    await act(async () => { view.rerender(tree(true)); });
    expect(await screen.findByText('Create a page')).toBeInTheDocument();
  });
});
