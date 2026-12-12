// @vitest-environment jsdom
/** Closing the last session must send the buddy back to its welcome screen, not leave it on the dead chat. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import React from 'react';

vi.mock('../src/renderer/components/InputBar', () => ({ default: () => <div data-testid="input" /> }));
vi.mock('../src/renderer/components/ChatView', () => ({ default: () => <div data-testid="chatview" /> }));
vi.mock('../src/renderer/components/SessionStrip', () => ({ default: () => <div /> }));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ perSession: {} }) }));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useSessionDefaults: () => ({}) }));
vi.mock('../src/renderer/hooks/useChromeMeasurements', () => ({ useChromeMeasurements: () => {} }));
vi.mock('../src/renderer/hooks/useStaleSends', () => ({ useStaleSends: () => {} }));
vi.mock('../src/renderer/hooks/useBlockedSend', () => ({ useBlockedSend: () => ({ showBlockedSend: () => {} }) }));
vi.mock('../src/renderer/components/buddy/useBuddyFeed', () => ({ useBuddyFeed: () => {} }));
vi.mock('../src/renderer/components/buddy/BuddyWelcome', () => ({ BuddyWelcome: () => <div data-testid="welcome" /> }));
import { BuddyChat } from '../src/renderer/components/buddy/BuddyChat';
import { ChatProvider } from '../src/renderer/state/chat-context';

afterEach(cleanup);

describe('BuddyChat when the last session closes', () => {
  it('falls back to the welcome screen', async () => {
    let dirCb: (() => void) | null = null;
    let sessions = [{ id: 's1', name: 'One' }];
    (window as any).claude = {
      detach: {
        getDirectory: vi.fn(async () => ({ windows: [{ sessions }] })),
        onDirectoryUpdated: (cb: () => void) => { dirCb = cb; return () => {}; },
      },
      buddy: { getViewedSession: vi.fn(async () => 's1'), setSession: vi.fn() },
      session: {},
    };
    render(<ChatProvider><BuddyChat /></ChatProvider>);
    await vi.waitFor(() => expect(screen.getByTestId('chatview')).toBeTruthy());
    sessions = [];
    await act(async () => { dirCb!(); });
    await vi.waitFor(() => expect(screen.getByTestId('welcome')).toBeTruthy());
    expect(screen.queryByTestId('chatview')).toBeNull();
  });
});
