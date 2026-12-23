// @vitest-environment jsdom
// A "/skill" message in a YouCoded-runtime chat: attached files go with it as paths, and a skill that does not
// start gives the words and files back.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { getChatNotice } from '../src/renderer/state/chat-notice-store';
import { rememberPastedText } from '../src/renderer/state/pasted-text-store';
import { MESSAGE_UNSURE } from '../src/renderer/utils/notice-words';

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

  it('takes the attached files along as paths and empties the box', async () => {
    render(composer('skill-ok'));
    await sendText('/summarize\nthe notes');
    expect(invokeSkill).toHaveBeenCalledWith('skill-ok', 'summarize', 'the notes /p/notes.txt');
    expect(box().value).toBe('');
    expect(screen.queryByText('notes.txt')).toBeNull();
  });

  it('with only a file and the command sends the file as its words', async () => {
    render(composer('skill-bare'));
    await sendText('/page-builder ');
    expect(invokeSkill).toHaveBeenCalledWith('skill-bare', 'page-builder', '/p/notes.txt');
  });

  it('that runs with a pasted-text card sends its words, and the other file as a path', async () => {
    const paste = '/p/youcoded-paste-1-abc123.txt';
    rememberPastedText(paste, 'long pasted words');
    render(<ChatProvider><SkillProvider><InputBar sessionId="skill-paste" provider="native" initialAttachments={[paste, '/p/notes.txt']} /></SkillProvider></ChatProvider>);
    await sendText('/summarize');
    expect(invokeSkill).toHaveBeenCalledWith('skill-paste', 'summarize', 'long pasted words /p/notes.txt');
    expect(screen.queryByText('Pasted text')).toBeNull();
    expect(screen.queryByText('notes.txt')).toBeNull();
  });

  it('that starts on Try again takes its words and files back out of the box, so Enter cannot run it twice', async () => {
    invokeSkill.mockResolvedValueOnce({ ok: false, reason: 'unreadable' }).mockResolvedValue({ ok: true });
    render(<>{composer('skill-retry')}</>);
    await sendText('/summarize the notes');
    await waitFor(() => expect(box().value).toBe('/summarize the notes'));
    const retry = getChatNotice('skill-retry')!.actions![0];
    await act(async () => { retry.onClick(); });
    expect(box().value).toBe('');
    expect(screen.queryByText('notes.txt')).toBeNull();
  });

  it('whose answer is lost says it cannot tell, and offers no Try again', async () => {
    invokeSkill.mockRejectedValue(Object.assign(new Error('timed out'), { outcomeUnknown: true }));
    render(composer('skill-lost'));
    await sendText('/summarize the notes');
    await waitFor(() => expect(box().value).toBe('/summarize the notes'));
    expect(getChatNotice('skill-lost')).toMatchObject({ text: MESSAGE_UNSURE });
    expect(getChatNotice('skill-lost')!.actions ?? []).toHaveLength(0);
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
