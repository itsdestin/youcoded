// @vitest-environment jsdom
//
// A past chat opened from the phone menu is only READ until a message is sent (Destin on the phone
// menu: "i wouldn't want a session to actually count as 'resumed' until a user sends a new message").
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import PastChatReader from './PastChatReader';
import { openPastChat, closePastChat } from '../state/past-chat-reader';
import { NARROW_VIEWPORT_QUERY } from '../hooks/use-narrow-viewport';

// The transcript itself is SessionPreviewPane's job (its own tests); here it only has to be there.
vi.mock('./SessionPreviewPane', () => ({ default: ({ title }: { title: string }) => <div data-testid="preview">{title}</div> }));

const chat = { sessionId: 'conv-9', name: 'Trip budget', projectSlug: 'home-me', projectPath: '/home/me/trips', provider: 'claude' };

// The reader belongs to the phone layout; declare the viewport (narrow-viewport rule).
function setNarrow(narrow: boolean) {
  window.matchMedia = ((q: string) => ({
    matches: q === NARROW_VIEWPORT_QUERY ? narrow : false, media: q,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  })) as any;
}

describe('PastChatReader', () => {
  beforeEach(() => { setNarrow(true); (window as any).claude = { session: { browse: vi.fn().mockResolvedValue([]) } }; });
  afterEach(() => { act(() => closePastChat()); cleanup(); });

  it('shows the past chat to read, with nothing restarted', () => {
    const onContinue = vi.fn();
    render(<PastChatReader onBack={vi.fn()} onContinue={onContinue} />);
    act(() => openPastChat(chat));
    expect(screen.getByTestId('preview')).toHaveTextContent('Trip budget');
    expect(screen.getByText(/Past chat · trips/)).toBeInTheDocument();
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('continues the chat only when a message is sent, with that message', () => {
    const onContinue = vi.fn();
    render(<PastChatReader onBack={vi.fn()} onContinue={onContinue} />);
    act(() => openPastChat(chat));
    const send = screen.getByRole('button', { name: 'Send and continue this chat' });
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Send a message to continue this chat'), { target: { value: '  add the hotel  ' } });
    fireEvent.click(send);
    expect(onContinue).toHaveBeenCalledWith(chat, 'add the hotel');
  });

  it('goes back to the menu without continuing', () => {
    const onBack = vi.fn();
    const onContinue = vi.fn();
    render(<PastChatReader onBack={onBack} onContinue={onContinue} />);
    act(() => openPastChat(chat));
    fireEvent.click(screen.getByRole('button', { name: 'Back to the menu' }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('draws nothing outside the phone layout', () => {
    setNarrow(false);
    render(<PastChatReader onBack={vi.fn()} onContinue={vi.fn()} />);
    act(() => openPastChat(chat));
    expect(screen.queryByTestId('preview')).toBeNull();
  });
});
