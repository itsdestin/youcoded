// @vitest-environment jsdom
// Publishing a theme: what the window says and offers when GitHub is not connected or publishing fails.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ allThemes: [{ slug: 'sunset', name: 'Sunset', dark: true, tokens: { canvas: '#000', accent: '#f00', fg: '#fff', 'fg-muted': '#999' } }] }),
}));
vi.mock('../src/renderer/components/ConnectGithubModal', () => ({
  default: ({ onConnected, signInAgain }: { onConnected: () => void; signInAgain?: boolean }) =>
    <button data-sign-in-again={String(!!signInAgain)} onClick={onConnected}>finish connecting</button>,
}));
import ThemeShareSheet from '../src/renderer/components/ThemeShareSheet';
import { GITHUB_SIGN_IN_EXPIRED } from '../src/shared/github-messages';

afterEach(cleanup);

function bridge(over: { authed: () => boolean; state?: unknown; publish?: () => Promise<unknown> }) {
  (window as any).claude = {
    github: { status: async () => ({ authed: over.authed() }) },
    theme: { marketplace: {
      generatePreview: async () => null,
      resolvePublishState: async () => over.state ?? { kind: 'draft' },
      publish: over.publish ?? (async () => ({ prUrl: 'u', prNumber: 1 })),
    } },
  };
}

const show = async () => { render(<ThemeShareSheet themeSlug="sunset" onClose={() => {}} />); await act(async () => {}); };

describe('the theme publish window', () => {
  it('offers to connect GitHub in place of Publish, and names no command-line tool', async () => {
    let authed = false;
    bridge({ authed: () => authed });
    await show();
    expect(screen.queryByRole('button', { name: 'Publish to Marketplace' })).toBeNull();
    expect(screen.queryByText(/CLI/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }));
    authed = true;
    await act(async () => { fireEvent.click(screen.getByText('finish connecting')); });
    expect(screen.getByRole('button', { name: 'Publish to Marketplace' })).toBeTruthy();
  });

  it('offers a new GitHub sign-in when publishing finds the stored one expired', async () => {
    bridge({ authed: () => true, publish: async () => { throw new Error(`Error invoking remote method 'theme-marketplace:publish': Error: ${GITHUB_SIGN_IN_EXPIRED}`); } });
    await show();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish to Marketplace' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }));
    // Without this the window sees the stored (dead) sign-in, says "connected" and closes.
    expect(screen.getByText('finish connecting').dataset.signInAgain).toBe('true');
    await act(async () => { fireEvent.click(screen.getByText('finish connecting')); });
    expect(screen.getByRole('button', { name: 'Publish to Marketplace' })).toBeTruthy();
    expect(screen.queryByText(/expired/)).toBeNull();
  });

  it('shows a publish failure without the app\'s internal wrapper', async () => {
    bridge({ authed: () => true, publish: async () => { throw new Error("Error invoking remote method 'theme-marketplace:publish': Error: GitHub said the name is taken."); } });
    await show();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Publish to Marketplace' })); });
    expect(screen.getByText('GitHub said the name is taken.')).toBeTruthy();
  });

  it('keeps an internal reason out of an unchecked publish status', async () => {
    bridge({ authed: () => true, state: { kind: 'unknown', reason: 'IPC failed' } });
    await show();
    expect(screen.getByText("Couldn't check whether this is already published.")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain('IPC failed');
  });
});
