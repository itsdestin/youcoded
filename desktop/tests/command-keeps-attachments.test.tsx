// @vitest-environment jsdom
// The app's own commands take no files: the command runs, its words leave the box, and the files stay attached.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { claimFirstMessage, holdFirstMessage, resetHeldMessages } from '../src/renderer/state/past-chat-reader';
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
afterEach(() => { cleanup(); resetHeldMessages(); vi.unstubAllGlobals(); });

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

  it('/model, which opens a picker, leaves the file too', async () => {
    const onOpenModelPicker = vi.fn();
    render(
      <ChatProvider><SkillProvider>
        <InputBar sessionId="keep-model" provider="native" onOpenModelPicker={onOpenModelPicker} />
      </SkillProvider></ChatProvider>,
    );
    await act(async () => { fireEvent.drop(box(), { dataTransfer: { types: ['Files'], files: [new File(['x'], 'notes.md')] } }); });
    fireEvent.change(box(), { target: { value: '/model' } });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    expect(onOpenModelPicker).toHaveBeenCalled();
    expect(box().value).toBe('');
    expect(screen.getByText('notes.md')).toBeInTheDocument();
  });

  // A past chat reopened from the phone sends its held message from outside the box.
  it('a held /clear with a file puts the file back in the box', async () => {
    holdFirstMessage('conv-keep', { words: '/clear', paths: ['/home/u/held.md'], sendId: 'send-1' });
    claimFirstMessage('conv-keep', 'keep-held');
    await act(async () => {
      render(
        <ChatProvider><SkillProvider>
          <InputBar sessionId="keep-held" provider="native" onToast={vi.fn()} />
        </SkillProvider></ChatProvider>,
      );
    });
    expect(native.clear).toHaveBeenCalled();
    expect(screen.getByText('held.md')).toBeInTheDocument();
  });
});
