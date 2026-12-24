// @vitest-environment jsdom
// Dragging onto the message box: files attach (by path on the computer, by upload in a browser); anything else is
// left to the text box.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

let dialog: Record<string, unknown>;
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  dialog = {};
  (window as any).claude = {
    dialog,
    session: { sendInput: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const composer = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const fileDrag = (files: File[]) => ({ dataTransfer: { types: ['Files'], files } });

describe('dropping on the message box', () => {
  it('in a browser uploads the dropped file and attaches it to the chat it was dropped on', async () => {
    let done!: (p: string) => void;
    dialog.uploadFile = vi.fn(() => new Promise<string>((r) => { done = r; }));
    const view = render(composer('drop-a'));
    await act(async () => { fireEvent.drop(box(), fileDrag([new File(['x'], 'photo.png')])); });
    view.rerender(composer('drop-b'));
    await act(async () => { done('/u/1-photo.png'); });
    expect(screen.queryByText('1-photo.png')).toBeNull();
    view.rerender(composer('drop-a'));
    expect(screen.getByText('1-photo.png')).toBeInTheDocument();
  });

  it('takes a file dropped on the conversation, not only on the box', async () => {
    dialog.pathForFile = (f: File) => `/home/u/${f.name}`;
    render(<div data-chat-drop><p>conversation</p>{composer('drop-area')}</div>);
    const drag = fileDrag([new File(['x'], 'notes.md')]);
    // Cancelled, or a browser would open the file and leave the app.
    expect(fireEvent.dragOver(screen.getByText('conversation'), drag)).toBe(false);
    await act(async () => { fireEvent.drop(screen.getByText('conversation'), drag); });
    expect(screen.getByText('notes.md')).toBeInTheDocument();
  });

  // Some drag sources hand over a file that is not on disk; the computer app has no upload to fall back on.
  it('on the computer says which dropped items could not be attached, and attaches the rest', async () => {
    const said = vi.fn();
    window.addEventListener(APP_NOTICE_EVENT, said);
    dialog.pathForFile = (f: File) => (f.name === 'notes.md' ? '/home/u/notes.md' : '');
    render(composer('drop-pathless'));
    await act(async () => { fireEvent.drop(box(), fileDrag([new File(['x'], 'notes.md'), new File(['x'], 'picture.png')])); });
    expect(screen.getByText('notes.md')).toBeInTheDocument();
    expect(said.mock.calls.map((c) => (c[0] as CustomEvent).detail.message)).toEqual(["Couldn't attach picture.png."]);
    said.mockClear();
    await act(async () => { fireEvent.drop(box(), fileDrag([new File(['x'], 'a.png'), new File(['x'], 'b.png')])); });
    expect(said.mock.calls.map((c) => (c[0] as CustomEvent).detail.message)).toEqual(["Couldn't attach 2 of the dropped items."]);
    window.removeEventListener(APP_NOTICE_EVENT, said);
  });

  it('leaves dragged text to the text box', () => {
    render(composer('drop-text'));
    const text = { dataTransfer: { types: ['text/plain'], files: [] } };
    // fireEvent answers false when something called preventDefault, which cancels the browser's own insertion.
    expect(fireEvent.dragOver(box(), text)).toBe(true);
    expect(fireEvent.drop(box(), text)).toBe(true);
    expect(fireEvent.dragOver(box(), fileDrag([]))).toBe(false);
  });
});

describe('pasting a copied file into the message box', () => {
  const clip = (files: File[], text = '') => ({
    clipboardData: {
      files,
      items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  });
  const pdf = () => new File(['x'], 'report.pdf', { type: 'application/pdf' });

  it('on the computer attaches the file by its path, even when the clipboard also names it', async () => {
    dialog.pathForFile = (f: File) => `/home/u/${f.name}`;
    dialog.saveClipboardImage = vi.fn();
    render(composer('paste-a'));
    let kept = true;
    await act(async () => { kept = fireEvent.paste(box(), clip([pdf()], '/home/u/report.pdf')); });
    expect(kept).toBe(false);
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    await act(async () => { fireEvent.paste(box(), clip([new File(['x'], 'cat.png', { type: 'image/png' })])); });
    expect(screen.getByText('cat.png')).toBeInTheDocument();
    expect(dialog.saveClipboardImage).not.toHaveBeenCalled();
  });

  it('still takes a screenshot, which has no path, the old way', async () => {
    dialog.pathForFile = () => '';
    dialog.saveClipboardImage = vi.fn(async () => '/tmp/paste-1.png');
    render(composer('paste-b'));
    await act(async () => { fireEvent.paste(box(), clip([new File(['x'], 'image.png', { type: 'image/png' })])); });
    expect(screen.getByText('paste-1.png')).toBeInTheDocument();
  });

  it('in a browser uploads a copied file, but pastes words as words', async () => {
    dialog.uploadFile = vi.fn(async (f: File) => `/u/${f.name}`);
    render(composer('paste-c'));
    let kept = false;
    await act(async () => { kept = fireEvent.paste(box(), clip([pdf()], 'A1\tB1')); });
    expect(kept).toBe(true);
    expect(dialog.uploadFile).not.toHaveBeenCalled();
    await act(async () => { fireEvent.paste(box(), clip([pdf()])); });
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
  });
});
