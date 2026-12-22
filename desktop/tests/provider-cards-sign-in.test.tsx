// @vitest-environment jsdom
// Settings → Cloud providers: what a sign-in card shows while the browser is open and after it ends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ChatGptBlock } from '../src/renderer/components/ModelProviderBlocks';
import { cancelSignIn, resetSignIn } from '../src/renderer/state/provider-sign-in-store';

let status: any;
const chatgpt = {
  supported: true,
  status: vi.fn(async () => status),
  // Main has not made its round yet when the card first re-reads.
  signIn: vi.fn(async () => true),
  cancelSignIn: vi.fn(async () => true),
  signOut: vi.fn(async () => true),
};

beforeEach(() => {
  status = { state: 'signed-out' };
  (window as any).claude = {
    capabilities: { openExternal: true },
    chatgpt,
    network: { check: async () => ({ online: true }) },
    shell: { openExternal: vi.fn() },
  };
});
afterEach(() => {
  cancelSignIn('chatgpt');
  resetSignIn('chatgpt');
  cleanup();
  vi.clearAllMocks();
  delete (window as any).claude;
});

describe('the ChatGPT card while the browser is open', () => {
  it('shows the waiting line and a Cancel that ends the shared sign-in', async () => {
    render(<ChatGptBlock />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with ChatGPT' }));
    expect(await screen.findByText('Waiting for the browser…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(chatgpt.cancelSignIn).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Sign in with ChatGPT' })).toBeInTheDocument();
  });

  it('a sign-in that fails in the browser ends the spinner with a failure notice', async () => {
    render(<ChatGptBlock />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with ChatGPT' }));
    await screen.findByText('Waiting for the browser…');
    status = { state: 'signed-out', signInFailed: 'access_denied' };
    expect(await screen.findByText('Signing in failed.', undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the browser…')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText('access_denied')).toBeInTheDocument();
  });
});
