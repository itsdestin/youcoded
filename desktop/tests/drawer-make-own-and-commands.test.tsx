// @vitest-environment jsdom
// "/" alone lists your commands as well as skills; "Make your own" sits beside "Add skills"; a card keeps the
// Marketplace name and your own skill says it is yours.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';

const row = { id: 'claudes-inbox:claudes-inbox', pluginName: 'claudes-inbox', displayName: 'Claudes Inbox', description: '', category: 'other', prompt: '/claudes-inbox', type: 'plugin', source: 'plugin', visibility: 'published' };
const mine = { id: 'weekly', displayName: 'Weekly', description: '', category: 'other', prompt: '/weekly', type: 'plugin', source: 'self', visibility: 'private' };
vi.mock('../src/renderer/state/skill-context', () => ({
  useSkills: () => ({
    drawerSkills: [row, mine], favorites: [], setFavorite: vi.fn(),
    drawerCommands: [
      { name: '/standup', description: 'Mine', source: 'filesystem', clickable: true },
      { name: '/compact', description: 'Built in', source: 'cc-builtin', clickable: true },
    ],
  }),
}));
vi.mock('../src/renderer/state/marketplace-context', () => ({
  useMarketplace: () => ({ skillEntries: [{ id: 'claudes-inbox', displayName: 'Inbox' }], installingIds: new Set(), favorites: [], themeFavorites: [] }),
  installTrackingKey: (type: string, id: string) => `${type}:${id}`,
}));
vi.mock('../src/renderer/state/marketplace-stats-context', () => ({ useMarketplaceStats: () => ({ plugins: {}, themes: {} }) }));

import { ChatProvider } from '../src/renderer/state/chat-context';
import CommandDrawer from '../src/renderer/components/CommandDrawer';
import MarketplaceCard from '../src/renderer/components/marketplace/MarketplaceCard';

beforeAll(() => {
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (window as any).claude = {};
});
afterEach(cleanup);

const drawer = () => render(
  <ChatProvider>
    <CommandDrawer open searchMode onSelect={() => {}} onSelectCommand={() => {}} onClose={() => {}} onOpenManager={() => {}} onOpenMarketplace={() => {}} />
  </ChatProvider>,
);

describe('the drawer', () => {
  it('"/" alone lists your commands, not the built-in ones', () => {
    drawer();
    expect(screen.getByText('/standup')).toBeInTheDocument();
    expect(screen.queryByText('/compact')).toBeNull();
  });
  it('"Make your own" asks for a chat with the request started', () => {
    const asked = vi.fn();
    window.addEventListener('youcoded:ask-in-new-session', (e) => asked((e as CustomEvent).detail), { once: true });
    drawer();
    fireEvent.click(screen.getByRole('button', { name: /Make your own/ }));
    expect(asked.mock.calls[0][0]).toMatchObject({ title: 'Make your own', leaveScreen: true });
  });
  it('shows the Marketplace name', () => {
    drawer();
    expect(screen.getAllByText('Inbox').length).toBeGreaterThan(0);
    expect(screen.queryByText('Claudes Inbox')).toBeNull();
  });
});

describe('the library card', () => {
  it('says a skill of yours is made by you', () => {
    render(<MarketplaceCard item={{ kind: 'skill', entry: mine as any }} installed onOpen={() => {}} />);
    expect(screen.getByText('Made by you')).toBeInTheDocument();
  });
});
