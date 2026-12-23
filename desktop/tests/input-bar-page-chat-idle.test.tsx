// @vitest-environment jsdom
// Beside a full-screen page the window shortcuts are blocked (utils/shortcut-gate.ts), so the box must not
// drop focus after a typing pause: every later key, Enter included, would be lost.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act, screen } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { setGlobalShortcutsBlocked } from '../src/renderer/utils/shortcut-gate';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  (window as any).claude = { session: { sendInput: vi.fn() }, skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) } };
});
afterEach(() => { cleanup(); setGlobalShortcutsBlocked(false); vi.useRealTimers(); vi.unstubAllGlobals(); });

function typeAndPause() {
  render(<ChatProvider><SkillProvider><InputBar sessionId="page" provider="native" compact /></SkillProvider></ChatProvider>);
  const box = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
  act(() => { box.focus(); });
  fireEvent.change(box, { target: { value: 'Say OK only' } });
  fireEvent.keyDown(box, { key: 'y' });
  act(() => { vi.advanceTimersByTime(2000); });
  return box;
}

describe('the message box after a typing pause', () => {
  it('keeps focus while a full-screen page blocks the shortcuts', () => {
    setGlobalShortcutsBlocked(true);
    const box = typeAndPause();
    expect(document.activeElement).toBe(box);
  });

  it('still lets go in the ordinary chat', () => {
    const box = typeAndPause();
    expect(document.activeElement).not.toBe(box);
  });
});
