// @vitest-environment jsdom
// A file on its way up from a phone or remote browser takes a while. Meanwhile its chat shows a waiting card and holds
// Send, and the file lands in the chat it was chosen for, even if another chat is on screen by then.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

let dialog: Record<string, unknown>;
let send: ReturnType<typeof vi.fn>;
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  dialog = {};
  send = vi.fn().mockResolvedValue({ status: 'sent' });
  (window as any).claude = {
    dialog,
    native: { send },
    session: { sendInput: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const composer = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const waiting = () => screen.queryByText('Adding attachment…');
const pressSend = () => act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
function later<T>() { let done!: (v: T) => void; const promise = new Promise<T>((r) => { done = r; }); return { promise, done }; }

// Each way a file gets in: the Attach button, a pasted picture, the right-click menu's paste, and a drop.
const ways: [string, (upload: Promise<string>) => Promise<void>, (path: string) => unknown][] = [
  ['Attach', async (upload) => {
    dialog.openFile = (chosen?: () => void) => { chosen?.(); return upload.then((p) => [p]); };
    fireEvent.click(document.querySelector('form button') as HTMLElement);
  }, (p) => p],
  ['pasted picture', async (upload) => {
    dialog.saveClipboardImage = () => upload;
    fireEvent.paste(box(), { clipboardData: { types: ['Files'], getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => new File(['x'], 'a.png') }] } });
  }, (p) => p],
  ['menu paste', async (upload) => {
    dialog.saveClipboardImage = () => upload;
    window.dispatchEvent(new Event('youcoded:composer-paste-image'));
  }, (p) => p],
  ['drop', async (upload) => {
    dialog.uploadFile = () => upload;
    fireEvent.drop(box(), { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.png')] } });
  }, (p) => p],
];

describe.each(ways)('a file still uploading (%s)', (name, start) => {
  it('shows a waiting card, holds Send, and lands in the chat it was chosen for', async () => {
    const id = `up-${name.replace(/ /g, '-')}`;
    const view = render(composer(id));
    fireEvent.change(box(), { target: { value: 'look at this' } });
    const upload = later<string>();
    await act(async () => { await start(upload.promise); });
    expect(waiting()).toBeInTheDocument();
    await pressSend();
    expect(send).not.toHaveBeenCalled();
    expect(box().value).toBe('look at this');

    view.rerender(composer(`${id}-other`));
    expect(waiting()).toBeNull();
    await act(async () => { upload.done('/u/1-a.png'); });
    expect(screen.queryByText('1-a.png')).toBeNull();
    view.rerender(composer(id));
    expect(screen.getByText('1-a.png')).toBeInTheDocument();
    expect(waiting()).toBeNull();
    await pressSend();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('a picker that is closed without choosing', () => {
  it('shows nothing and leaves Send working', async () => {
    dialog.openFile = async () => [];
    render(composer('up-cancel'));
    fireEvent.change(box(), { target: { value: 'hello' } });
    await act(async () => { fireEvent.click(document.querySelector('form button') as HTMLElement); });
    expect(waiting()).toBeNull();
    await pressSend();
    expect(send).toHaveBeenCalledTimes(1);
  });
});
