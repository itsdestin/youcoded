// @vitest-environment jsdom
// The website question on a watched chat: drawn from what the device running the chat published (this device's browser has no such question),
// with only buttons that do something from here.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneBrowserAskCard, useOwnBrowser } from '../src/renderer/components/browser/BrowserAskCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import type { BrowserPrompt } from '../src/shared/browser-types';

afterEach(() => { cleanup(); resetWatchStates(); });

const handoff = { id: 'p1', kind: 'handoff', message: 'Sign in to the shop.' } as BrowserPrompt;

describe('a website question on a watched chat', () => {
  it('is never read from this device\'s own browser', () => {
    (window as any).claude = { browser: {}, capabilities: { assistantBrowser: true }, mesh: { state: async () => ({ devices: [] }) }, session: {} };
    const own = renderHook(() => useOwnBrowser('local')).result.current;
    applyWatchState({ sessionId: 'w', hostDevice: 'hostdev', version: 'v', state: 'live' });
    expect([own, renderHook(() => useOwnBrowser('w')).result.current]).toEqual([true, false]);
  });
  it('"do this yourself" names the device to do it on and offers only "I can\'t do this", which is sent', async () => {
    const answer = vi.fn(async () => true);
    (window as any).claude = { browser: { answer }, mesh: { state: async () => ({ devices: [{ id: 'hostdev', name: 'Laptop' }] }) }, session: {} };
    applyWatchState({ sessionId: 'w', hostDevice: 'hostdev', version: 'v', state: 'live' });
    render(<ChatProvider><PhoneBrowserAskCard sessionId="w" prompt={handoff} /></ChatProvider>);
    expect(await screen.findByText('Sign in to the shop. Do this in the browser on Laptop.')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(["I can't do this"]);
    fireEvent.click(screen.getByRole('button'));
    expect(answer).toHaveBeenCalledWith('w', 'p1', 'cant');
  });
});

describe('an answer that does not reach the running device', () => {
  const draw = (answer: () => Promise<boolean>, prompt: BrowserPrompt) => {
    (window as any).claude = { browser: { answer }, mesh: { state: async () => ({ devices: [] }) }, session: {} };
    applyWatchState({ sessionId: 'w', hostDevice: 'hostdev', version: 'v', state: 'live' });
    render(<ChatProvider><PhoneBrowserAskCard sessionId="w" prompt={prompt} /></ChatProvider>);
  };
  const NOTE = /couldn.t confirm your answer reached the session/;
  it('says so on the hand-off card', async () => {
    draw(async () => false, handoff);
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
  });
  it('says so on a permission card', async () => {
    draw(async () => false, { id: 'p2', kind: 'final', message: 'Buy it?' } as BrowserPrompt);
    fireEvent.click(screen.getByRole('button', { name: /^Yes/ }));
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
  });
});
