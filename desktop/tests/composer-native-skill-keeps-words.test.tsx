// @vitest-environment jsdom
// A "/skill" message in a YouCoded-runtime chat: a skill that does not start gives the words back, and attached
// files (which a skill cannot take yet) are never thrown away.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

let invokeSkill: ReturnType<typeof vi.fn>;
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  invokeSkill = vi.fn().mockResolvedValue({ ok: true });
  (window as any).claude = {
    native: { supported: true, send: vi.fn(), invokeSkill },
    session: { sendInput: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const composer = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" initialAttachments={['/p/notes.txt']} /></SkillProvider></ChatProvider>;
const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const sendText = async (value: string) => {
  fireEvent.change(box(), { target: { value } });
  await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
};

describe('a skill typed into a YouCoded-runtime chat', () => {
  it('that does not start gives the words and files back', async () => {
    invokeSkill.mockResolvedValue({ ok: false, reason: 'not-a-skill' });
    render(composer('skill-fail'));
    await sendText('/sumarize the notes');
    await waitFor(() => expect(box().value).toBe('/sumarize the notes'));
    expect(screen.getByText('notes.txt')).toBeInTheDocument();
  });

  it('that runs clears the words and keeps the attached files in the box', async () => {
    render(composer('skill-ok'));
    await sendText('/summarize\nthe notes');
    expect(invokeSkill).toHaveBeenCalledWith('skill-ok', 'summarize', 'the notes');
    expect(box().value).toBe('');
    expect(screen.getByText('notes.txt')).toBeInTheDocument();
  });

  it('that fails after you moved on returns the words to its own chat only', async () => {
    let answer!: (v: unknown) => void;
    invokeSkill.mockReturnValue(new Promise((r) => { answer = r; }));
    const view = render(composer('skill-a'));
    await sendText('/nope');
    view.rerender(composer('skill-b'));
    fireEvent.change(box(), { target: { value: 'words for b' } });
    await act(async () => { answer({ ok: false, reason: 'turn-in-flight' }); });
    expect(box().value).toBe('words for b');
    view.rerender(composer('skill-a'));
    expect(box().value).toBe('/nope');
  });
});
