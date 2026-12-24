// @vitest-environment jsdom
// The website question on a watched chat: drawn from what the device running the chat published (this device's browser has no such question),
// with only buttons that do something from here.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatBrowserAsk } from '../src/renderer/components/browser/BrowserAskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import type { BrowserPrompt } from '../src/shared/browser-types';

afterEach(() => { cleanup(); resetWatchStates(); });

const handoff = { id: 'p1', kind: 'handoff', message: 'Sign in to the shop.' } as BrowserPrompt;

describe('a website question on a watched chat', () => {
  it('"do this yourself" names the device to do it on and offers only "I can\'t do this", which is sent', async () => {
    const answer = vi.fn(async () => true);
    (window as any).claude = { browser: { answer }, mesh: { state: async () => ({ devices: [{ id: 'hostdev', name: 'Laptop' }] }) }, session: {} };
    applyWatchState({ sessionId: 'w', hostDevice: 'hostdev', version: 'v', state: 'live' });
    render(<ChatProvider><ChatBrowserAsk sessionId="w" browserAsk={handoff} /></ChatProvider>);
    expect(await screen.findByText('Sign in to the shop. Do this in the browser on Laptop.')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(["I can't do this"]);
    fireEvent.click(screen.getByRole('button'));
    expect(answer).toHaveBeenCalledWith('w', 'p1', 'cant');
  });
});
