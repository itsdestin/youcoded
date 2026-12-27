// @vitest-environment jsdom
// A chat another device runs (watching deck W-13, full parity): pasted pictures and picked files are uploaded to that device first, the chip shows sending then ready, a failure shows
// on its chip with a retry, and Send waits for every chip. No "not supported from a remote client" sentence is shown.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { ChatProvider } from '../state/chat-context';
import { SkillProvider } from '../state/skill-context';
import InputBar from './InputBar';
import { queueBrowserStorage } from '../../../tests/helpers/queue-browser-storage';
import { applyWatchState, resetWatchStates } from '../state/watch-state';
import { LATE_DELIVERED_EVENT } from '../state/submit-outgoing';
import { notFromRemote } from '../../shared/watch-limits';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
beforeEach(() => { Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }); sessionStorage.clear(); });

describe('InputBar on a chat another device runs', () => {
  const saveClipboardImage = vi.fn<() => Promise<string | null>>();
  const uploadAttachment = vi.fn();
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    saveClipboardImage.mockReset(); uploadAttachment.mockReset();
    (window as any).claude = {
      native: { supported: true, send: vi.fn().mockResolvedValue({ status: 'sent' }) },
      session: { sendInput: vi.fn() },
      dialog: { saveClipboardImage },
      mesh: { uploadAttachment, state: async () => ({ on: false }) },
      skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
    };
    applyWatchState({ sessionId: 'sess-w', hostDevice: 'ab', version: 'v', state: 'live' });
  });
  afterEach(() => { resetWatchStates(); cleanup(); vi.restoreAllMocks(); });
  const renderComposer = () => {
    render(<ChatProvider><SkillProvider><InputBar sessionId="sess-w" provider="native" /></SkillProvider></ChatProvider>);
    return screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
  };
  const paste = () => act(() => { window.dispatchEvent(new CustomEvent('youcoded:composer-paste-image')); });

  // "Typing in the terminal counts like typing in the chat": the watched picture takes no keys of its own, so they go to the box.
  it('a letter typed at the watched terminal picture goes into the message box', () => {
    const picture = document.body.appendChild(document.createElement('div'));
    picture.setAttribute('data-watched-terminal', '');
    const box = renderComposer();
    box.blur();
    fireEvent.keyDown(picture, { key: 'h' });
    expect(document.activeElement).toBe(box);
    picture.remove();
  });

  it('a pasted picture shows "Sending", blocks Send until it is uploaded, then names the path on the OTHER device', async () => {
    saveClipboardImage.mockResolvedValue('/home/me/clip.png');
    let finish!: (v: unknown) => void;
    uploadAttachment.mockReturnValue(new Promise((r) => { finish = r; }));
    const box = renderComposer();
    fireEvent.change(box, { target: { value: 'look' } });
    paste();
    expect(await screen.findByTestId('chip-uploading')).toBeInTheDocument();
    expect(uploadAttachment).toHaveBeenCalledWith({ sessionId: 'sess-w', localPath: '/home/me/clip.png' });
    expect(screen.getByRole('button', { name: /send/i })).toBeDisabled();
    await act(async () => { finish({ ok: true, path: '/tmp/claude-desktop-uploads/1-clip.png' }); });
    await waitFor(() => expect(screen.queryByTestId('chip-uploading')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /send/i })).not.toBeDisabled();
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect((window as any).claude.native.send).toHaveBeenCalled());
    const args = (window as any).claude.native.send.mock.calls[0];
    expect(args[2]).toEqual(['/tmp/claude-desktop-uploads/1-clip.png']);   // the other device's path, never this device's
    expect(document.body.textContent).not.toContain(notFromRemote('').trim());
  });

  it('a failed upload shows its reason on the chip with Try again; Send stays blocked; Try again succeeds', async () => {
    saveClipboardImage.mockResolvedValue('/home/me/clip.png');
    uploadAttachment.mockResolvedValueOnce({ ok: false, reason: 'too-big', message: 'That file is over 25 MB.' }).mockResolvedValueOnce({ ok: true, path: '/up/clip.png' });
    const box = renderComposer();
    fireEvent.change(box, { target: { value: 'x' } });
    paste();
    expect(await screen.findByTestId('chip-upload-failed')).toHaveTextContent('over 25 MB');
    expect(screen.getByRole('button', { name: /send/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByTestId('chip-upload-failed')).not.toBeInTheDocument());
    expect(uploadAttachment).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /send/i })).not.toBeDisabled();
  });

  it('removing a chip that failed unblocks Send', async () => {
    saveClipboardImage.mockResolvedValue('/home/me/clip.png');
    uploadAttachment.mockResolvedValue({ ok: false, reason: 'no-answer', message: 'not sent' });
    const box = renderComposer();
    fireEvent.change(box, { target: { value: 'x' } });
    paste();
    await screen.findByTestId('chip-upload-failed');
    fireEvent.click(screen.getByRole('button', { name: /^Remove / }));
    expect(screen.getByRole('button', { name: /send/i })).not.toBeDisabled();
  });

  it('a chat this device runs itself still attaches the local path with no upload', async () => {
    resetWatchStates();
    saveClipboardImage.mockResolvedValue('/home/me/local.png');
    renderComposer();
    paste();
    expect(await screen.findByRole('button', { name: 'Remove local.png' })).toBeInTheDocument();
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it('words put back in the box for a send the other device later confirmed are cleared, but a newer draft is left alone', async () => {
    const box = renderComposer();
    fireEvent.change(box, { target: { value: 'the words' } });
    act(() => { window.dispatchEvent(new CustomEvent(LATE_DELIVERED_EVENT, { detail: { sessionId: 'sess-w', text: 'other words', paths: [] } })); });
    expect(box.value).toBe('the words');
    act(() => { window.dispatchEvent(new CustomEvent(LATE_DELIVERED_EVENT, { detail: { sessionId: 'sess-w', text: 'the words', paths: [] } })); });
    await waitFor(() => expect(box.value).toBe(''));
  });

  it('a send confirmed late while that chat is NOT on screen is removed from its saved draft (only if it holds exactly those words)', async () => {
    const tree = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const { rerender } = render(tree('sess-w'));
    const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: 'delivered words' } });
    rerender(tree('sess-other'));                      // the chat goes off screen with its draft saved
    act(() => { window.dispatchEvent(new CustomEvent(LATE_DELIVERED_EVENT, { detail: { sessionId: 'sess-w', text: 'something else', paths: [] } })); });
    rerender(tree('sess-w'));
    expect(box().value).toBe('delivered words');       // different words: left alone
    fireEvent.change(box(), { target: { value: 'delivered words' } });
    rerender(tree('sess-other'));
    act(() => { window.dispatchEvent(new CustomEvent(LATE_DELIVERED_EVENT, { detail: { sessionId: 'sess-w', text: 'delivered words', paths: [] } })); });
    rerender(tree('sess-w'));
    expect(box().value).toBe('');                      // the same words: gone, so they cannot be sent again by accident
  });

  it('"@" never searches this device for a folder that is on the other one', async () => {
    const findFiles = vi.fn(); const listAllFiles = vi.fn();
    Object.assign((window as any).claude, { fs: { findFiles }, artifacts: { listAllFiles } });
    render(<ChatProvider><SkillProvider><InputBar sessionId="sess-w" provider="native" folder="/home/them/project" /></SkillProvider></ChatProvider>);
    fireEvent.change(screen.getByPlaceholderText('Message your assistant...'), { target: { value: 'read @no', selectionStart: 8 } });
    await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
    expect(findFiles).not.toHaveBeenCalled();
    expect(listAllFiles).not.toHaveBeenCalled();
  });

  it('a long paste is sent as its words, never as a file on this device', async () => {
    Object.assign((window as any).claude, { fs: { savePastedText: vi.fn().mockResolvedValue('/home/me/youcoded-paste-1-abc123.txt') } });
    const box = renderComposer();
    const long = 'word '.repeat(2000);
    fireEvent.paste(box, { clipboardData: { getData: () => long, items: [], files: [], types: ['text/plain'] } });
    expect(await screen.findByRole('button', { name: 'Remove Pasted text' })).toBeInTheDocument();
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect((window as any).claude.native.send).toHaveBeenCalled());
    const args = (window as any).claude.native.send.mock.calls[0];
    expect(args[1]).toContain('word word');
    expect(args[2]).toEqual([]);
    expect(uploadAttachment).not.toHaveBeenCalled();
  });
});
