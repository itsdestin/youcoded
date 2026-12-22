// @vitest-environment jsdom
/** The buddy's screenshot button: the picture the host saves must show up as an attachment in the buddy's chat box. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import React from 'react';

vi.mock('../src/renderer/components/ChatView', () => ({ default: () => <div /> }));
vi.mock('../src/renderer/components/SessionStrip', () => ({ default: () => <div /> }));
vi.mock('../src/renderer/hooks/useAttentionSummary', () => ({ useAttentionSummary: () => ({ perSession: {} }) }));
vi.mock('../src/renderer/hooks/useSessionDefaults', () => ({ useSessionDefaults: () => ({}) }));
vi.mock('../src/renderer/hooks/useChromeMeasurements', () => ({ useChromeMeasurements: () => {} }));
vi.mock('../src/renderer/hooks/useStaleSends', () => ({ useStaleSends: () => {} }));
vi.mock('../src/renderer/components/buddy/useBuddyFeed', () => ({ useBuddyFeed: () => {} }));
import { BuddyChat } from '../src/renderer/components/buddy/BuddyChat';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

afterEach(cleanup);

describe('the buddy screenshot button', () => {
  it('attaches the captured picture to the chat box, and stops listening when the chat closes', async () => {
    (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
    let attach: ((filePath: string) => void) | null = null;
    const off = vi.fn();
    (window as any).claude = {
      detach: { getDirectory: async () => ({ windows: [{ sessions: [{ id: 's1', name: 'One', provider: 'native' }] }] }), onDirectoryUpdated: () => () => {} },
      buddy: { getViewedSession: async () => 's1', setSession: vi.fn(), onAttachFile: (cb: (p: string) => void) => { attach = cb; return off; } },
      native: { supported: true },
      session: {},
      skills: { list: async () => [], getFavorites: async () => [], getChips: async () => [], getCuratedDefaults: async () => [] },
    };
    const view = render(<ChatProvider><SkillProvider><BuddyChat /></SkillProvider></ChatProvider>);
    await vi.waitFor(() => expect(screen.getByRole('textbox')).toBeTruthy());

    await act(async () => {}); // let the chat box's own listeners attach before the picture arrives
    expect(attach).toBeTypeOf('function');
    await act(async () => { attach!('/tmp/youcoded-buddy-capture-1.png'); });
    expect(await screen.findByRole('button', { name: 'Remove youcoded-buddy-capture-1.png' })).toBeTruthy();

    view.unmount();
    expect(off).toHaveBeenCalled();
  });
});
