// @vitest-environment jsdom
// The listing page drawn from a page's own facts: the name card beside the reading, What this can do and Needs from the page's real
// connection lines, and nothing the app cannot know (no install chip without a count, no buttons without a handler, no preview picture).
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { ListingDetails } from '../src/renderer/components/pages/sharing/ShareDesignsR2';

afterEach(cleanup);
const base = { name: 'Money', description: 'Bills and spending.', icon: 'money' as const, installs: null, can: [], needs: [] };

describe('the listing page', () => {
  it('shows the name, the description and Not reviewed, and no install chip while the count is unknown', () => {
    render(<ListingDetails facts={base} onClose={() => {}} screen="pages/library/settings" />);
    expect(screen.getByText('Money')).toBeInTheDocument();
    expect(screen.getByText('Not reviewed')).toBeInTheDocument();
    expect(screen.queryByText(/install/i)).toBeNull();
    expect(screen.getByText('What it does')).toBeInTheDocument();
    expect(screen.queryByText('What this can do')).toBeNull();
    expect(screen.queryByRole('button', { name: /Install|Create your own/ })).toBeNull();
  });

  it('names what the page can reach and the sign-ins it needs, from its own connection lines', () => {
    render(<ListingDetails onClose={() => {}} screen="pages/library/settings"
      facts={{ ...base, installs: 128, can: [{ id: 'c1', kind: 'public', address: 'api.example.com' } as never], needs: ['Plaid'] }} />);
    expect(screen.getByText(/128/)).toBeInTheDocument();
    expect(screen.getByText('What this can do')).toBeInTheDocument();
    expect(screen.getByText('Read public information from api.example.com.')).toBeInTheDocument();
    expect(screen.getByText('Your own Plaid sign-in')).toBeInTheDocument();
  });

  it('draws the marketplace\'s own parts only when they are known: author chip, original\'s name, and the two buttons', () => {
    const install = vi.fn(); const own = vi.fn();
    render(<ListingDetails onClose={() => {}} screen="pages/library/settings"
      facts={{ ...base, author: 'sam', forkedFrom: 'Budget basics', onInstall: install, onCreateOwn: own }} />);
    expect(screen.getByText('sam')).toBeInTheDocument();
    expect(screen.getByText(/Originally forked from/)).toBeInTheDocument();
    expect(screen.getByText('Budget basics')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create your own' }));
    expect(install).toHaveBeenCalledTimes(1);
    expect(own).toHaveBeenCalledTimes(1);
  });

  it('draws no author chip, no "forked from" line and no preview or version notes when the marketplace gave none', () => {
    render(<ListingDetails facts={base} onClose={() => {}} screen="pages/library/settings" />);
    expect(screen.queryByText(/Originally forked/)).toBeNull();
    expect(document.querySelector('[data-author]')).toBeNull();
    expect(screen.queryByText('What changed')).toBeNull();
  });
});

// Both buttons download the page, so neither looks usable with no internet.
it('greys Install and Create your own while offline', () => {
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
  render(<ListingDetails facts={{ ...base, onInstall: () => {}, onCreateOwn: () => {} }} onClose={() => {}} screen="pages/library/settings" />);
  for (const name of ['Install', 'Create your own']) {
    expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
  }
  vi.restoreAllMocks();
});
