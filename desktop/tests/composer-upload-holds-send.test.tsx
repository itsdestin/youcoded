// @vitest-environment jsdom
// While a phone or browser is still sending a file up, the chat says so and holds Send; the file lands in the chat
// it was picked in, whichever is on screen by then.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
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

/** Opens the attach button, taking its menu's file entry if it has one. */
async function pressAttach() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /attach/i })); });
}
const send = () => screen.getByRole('button', { name: 'Send message' });
const type = (words: string) => fireEvent.change(box(), { target: { value: words } });

describe('sending a file up from a phone or browser', () => {
  it('Attach holds Send and shows a card until the file is there, in the chat it was picked in', async () => {
    let done!: (p: string[]) => void;
    dialog.openFile = vi.fn((_anchor?: unknown, onUploading?: () => void) => { onUploading?.(); return new Promise<string[]>((r) => { done = r; }); });
    const view = render(composer('up-a'));
    type('look at this');
    await pressAttach();
    expect(screen.getByRole('status')).toHaveTextContent('Adding file…');
    expect(send()).toBeDisabled();
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box().value).toBe('look at this');

    view.rerender(composer('up-b'));
    expect(screen.queryByText('Adding file…')).toBeNull();
    await act(async () => { done(['/u/1-photo.png']); });
    expect(screen.queryByText('1-photo.png')).toBeNull();
    view.rerender(composer('up-a'));
    expect(screen.getByText('1-photo.png')).toBeInTheDocument();
    expect(screen.queryByText('Adding file…')).toBeNull();
    expect(send()).toBeEnabled();
  });

  it('a pasted picture does the same', async () => {
    let done!: (p: string) => void;
    dialog.saveClipboardImage = vi.fn((_file?: File, onUploading?: () => void) => { onUploading?.(); return new Promise<string>((r) => { done = r; }); });
    const view = render(composer('paste-a'));
    type('this one');
    await act(async () => { fireEvent.paste(box(), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => new File(['x'], 'p.png') }], getData: () => '' } }); });
    expect(screen.getByRole('status')).toHaveTextContent('Adding file…');
    expect(send()).toBeDisabled();
    view.rerender(composer('paste-b'));
    await act(async () => { done('/u/2-pasted.png'); });
    expect(screen.queryByText('2-pasted.png')).toBeNull();
    view.rerender(composer('paste-a'));
    expect(screen.getByText('2-pasted.png')).toBeInTheDocument();
    expect(send()).toBeEnabled();
  });

  it('a picture pasted from the right-click or long-press menu does the same', async () => {
    let done!: (p: string) => void;
    dialog.saveClipboardImage = vi.fn((_file?: File, onUploading?: () => void) => { onUploading?.(); return new Promise<string>((r) => { done = r; }); });
    const view = render(composer('menu-a'));
    type('from the menu');
    await act(async () => { window.dispatchEvent(new CustomEvent('youcoded:composer-paste-image')); });
    expect(screen.getByRole('status')).toHaveTextContent('Adding file…');
    expect(send()).toBeDisabled();
    view.rerender(composer('menu-b'));
    await act(async () => { done('/u/4-menu.png'); });
    expect(screen.queryByText('4-menu.png')).toBeNull();
    view.rerender(composer('menu-a'));
    expect(screen.getByText('4-menu.png')).toBeInTheDocument();
    expect(send()).toBeEnabled();
  });

  it('a dropped file holds Send too', async () => {
    let done!: (p: string) => void;
    dialog.uploadFile = vi.fn(() => new Promise<string>((r) => { done = r; }));
    render(composer('drop-hold'));
    type('words');
    await act(async () => { fireEvent.drop(box(), fileDrag([new File(['x'], 'a.png')])); });
    expect(send()).toBeDisabled();
    await act(async () => { done('/u/3-a.png'); });
    expect(send()).toBeEnabled();
  });

  it('a copied file pasted on a browser holds Send too', async () => {
    let done!: (p: string) => void;
    dialog.uploadFile = vi.fn(() => new Promise<string>((r) => { done = r; }));
    render(composer('paste-file'));
    type('words');
    await act(async () => { fireEvent.paste(box(), { clipboardData: { files: [new File(['x'], 'a.pdf', { type: 'application/pdf' })], items: [], getData: () => '' } }); });
    expect(send()).toBeDisabled();
    await act(async () => { done('/u/5-a.pdf'); });
    expect(send()).toBeEnabled();
    expect(screen.getByText('5-a.pdf')).toBeInTheDocument();
  });

  it('a picker that answers at once shows no card', async () => {
    dialog.openFile = vi.fn(async () => ['/home/u/notes.md']);
    render(composer('desk'));
    await pressAttach();
    expect(screen.getByText('notes.md')).toBeInTheDocument();
    expect(screen.queryByText('Adding file…')).toBeNull();
  });
});
