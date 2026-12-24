// @vitest-environment jsdom
// The phone's terminal view shows Attach, so what is attached there must go with the line.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { makeDraftToken, expandDraftTokens } from '../src/renderer/components/context-menu/compose-ref';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

let sendInput: ReturnType<typeof vi.fn>;
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  sendInput = vi.fn();
  (window as any).claude = {
    session: { sendInput, canSend: () => true },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
  vi.useFakeTimers();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('terminal view with a file attached', () => {
  it.each(['Enter', 'the Send button'])('%s types the file, then the line, and clears the card', (how) => {
    render(<ChatProvider><SkillProvider><InputBar sessionId="term" provider="claude" minimal initialAttachments={['/u/photo.png']} /></SkillProvider></ChatProvider>);
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    const chip = makeDraftToken({ id: 'r', kind: 'doc', path: '/p/notes.md', fileName: 'notes.md', quote: 'quoted', label: 'notes.md' });
    fireEvent.change(box, { target: { value: `look at ${chip}` } });
    if (how === 'Enter') fireEvent.keyDown(box, { key: 'Enter' });
    else fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(box.value).toBe('');
    expect(screen.queryByText('photo.png')).toBeNull();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(sendInput.mock.calls.map((c) => c[1])).toEqual(['/u/photo.png ', `${expandDraftTokens(`look at ${chip}`)}\r`]);
  });
});
