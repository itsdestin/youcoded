// @vitest-environment jsdom
// /compact, /clear and /copy take no files: the command runs, its words leave the box, and the files stay attached.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

let native: { compact: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> };
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  native = { compact: vi.fn().mockResolvedValue({ ok: true }), clear: vi.fn().mockResolvedValue({ ok: true }) };
  (window as any).claude = {
    dialog: { pathForFile: (f: File) => `/home/u/${f.name}` },
    native,
    session: { sendInput: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;

describe('a command that takes no files', () => {
  it.each(['/compact', '/clear', '/copy'])('%s leaves the attached file in place and says so', async (command) => {
    const onToast = vi.fn();
    render(
      <ChatProvider><SkillProvider>
        <InputBar sessionId={`keep-${command.slice(1)}`} provider="native" onToast={onToast} getSessionState={() => ({ timeline: [], assistantTurns: new Map() }) as any} />
      </SkillProvider></ChatProvider>,
    );
    await act(async () => { fireEvent.drop(box(), { dataTransfer: { types: ['Files'], files: [new File(['x'], 'notes.md')] } }); });
    fireEvent.change(box(), { target: { value: command } });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    expect(box().value).toBe('');
    expect(screen.getByText('notes.md')).toBeInTheDocument();
    expect(onToast).toHaveBeenCalledWith(`Attachments were left out of ${command}. They're still attached.`);
  });
});
