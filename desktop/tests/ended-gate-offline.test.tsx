// @vitest-environment jsdom
// A chat that never started says "No internet connection." only when the app's own check says so.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

vi.mock('../src/renderer/components/Icons', () => ({ ThemeMascot: () => null, AppIcon: () => null }));
import MovedGate, { EndedGate } from '../src/renderer/components/MovedGate';

const online = (value: boolean) => { (window as any).claude = { network: { check: vi.fn(async () => ({ online: value })) } }; };
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('the taken-over cover', () => {
  it('says the chat stopped here and what can be done with it', () => {
    render(<MovedGate device="Phone" onExit={() => {}} onResume={() => {}} />);
    expect(screen.getByText('This chat stopped here when it moved. You can resume it on this device, or close it out.')).toBeTruthy();
  });
});

describe('the ended-chat cover', () => {
  it('names the missing connection for a chat that could not start', async () => {
    online(false);
    render(<EndedGate talked={false} onClose={() => {}} onAgain={() => {}} />);
    expect(await screen.findByText('No internet connection.')).toBeTruthy();
  });

  it('keeps the general words when the computer is online, and never checks for a chat that had started', async () => {
    online(true);
    render(<EndedGate talked={false} onClose={() => {}} onAgain={() => {}} />);
    await act(async () => {});
    expect(screen.getByText('Session ended unexpectedly.')).toBeTruthy();
    cleanup();
    online(false);
    render(<EndedGate talked onClose={() => {}} onAgain={() => {}} />);
    await act(async () => {});
    expect(screen.getByText('Session ended unexpectedly.')).toBeTruthy();
    expect((window as any).claude.network.check).not.toHaveBeenCalled();
  });

  it('never blames the connection for a chat that does not need it', async () => {
    for (const provider of ['native', 'shell'] as const) {
      online(false);
      render(<EndedGate talked={false} provider={provider} onClose={() => {}} onAgain={() => {}} />);
      await act(async () => {});
      expect(screen.getByText('Session ended unexpectedly.')).toBeTruthy();
      cleanup();
    }
  });
});
