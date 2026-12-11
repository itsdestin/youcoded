// @vitest-environment jsdom
// The listing page drawn from a page's own facts: the name card beside the reading, What this can do and Needs from the page's real
// connection lines, and nothing the app cannot know (no install chip without a count, no Install button, no preview picture).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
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
});
