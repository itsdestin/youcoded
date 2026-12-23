// @vitest-environment jsdom
// The message box: "@" attaches a file from the chat's folder; a very long paste becomes a "Pasted text" card.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { writeComposerDraft } from '../src/renderer/components/composer-draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

const PASTE_PATH = '/home/me/.cache/youcoded/pastes/youcoded-paste-1-abc.txt';
const LONG = 'line\n'.repeat(1001); // 5005 characters

let send: ReturnType<typeof vi.fn>;
let findFiles: ReturnType<typeof vi.fn>;
let savePastedText: ReturnType<typeof vi.fn>;
let listAllFiles: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (global as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  flushRecoveryDrafts(); sessionStorage.clear();
  send = vi.fn().mockResolvedValue({ status: 'sent' });
  findFiles = vi.fn(async (_f: string, q: string) => ({ ok: true, files: ['plan.md', 'notes/plan-old.txt'].filter((p) => p.includes(q)), truncated: false }));
  savePastedText = vi.fn().mockResolvedValue(PASTE_PATH);
  listAllFiles = vi.fn();
  (window as any).claude = {
    native: { supported: true, send },
    session: { sendInput: vi.fn() },
    dialog: { saveClipboardImage: vi.fn() },
    fs: { findFiles, savePastedText, readHead: vi.fn().mockResolvedValue({ ok: true, text: 'start', truncated: true }) },
    artifacts: { listAllFiles, listFolder: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const tree = (sessionId: string, folder: string | undefined, provider: 'native' | 'claude' = 'native') => (
  <EscCloseProvider><ChatProvider><SkillProvider><InputBar sessionId={sessionId} folder={folder} provider={provider} /></SkillProvider></ChatProvider></EscCloseProvider>
);
const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
/** Type one character at the end, as a keyboard does. */
const type = (chars: string) => {
  for (const c of chars) {
    const el = box();
    const next = el.value + c;
    fireEvent.change(el, { target: { value: next, selectionStart: next.length, selectionEnd: next.length } });
  }
};
const paste = (text: string) => fireEvent.paste(box(), { clipboardData: { items: [], getData: (t: string) => (t === 'text/plain' ? text : '') } });
const enter = () => fireEvent.keyDown(box(), { key: 'Enter' });

describe('typing "@"', () => {
  it('lists the folder, narrows as you type, and Enter attaches the picked file without sending', async () => {
    render(tree('s1', '/work'));
    type('@');
    expect(await screen.findByRole('option', { name: /plan\.md/ })).toBeInTheDocument();
    type('old');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    enter();
    expect(await screen.findByRole('button', { name: 'Remove plan-old.txt' })).toBeInTheDocument();
    expect(box()).toHaveValue('');
    expect(send).not.toHaveBeenCalled();
    enter();
    await waitFor(() => expect(send).toHaveBeenCalledWith('s1', '/work/notes/plan-old.txt', ['/work/notes/plan-old.txt'], expect.anything()));
  });

  it('keeps the sentence when picked in the middle of one, and arrows choose', async () => {
    render(tree('s2', '/work'));
    type('read @plan');
    await screen.findByRole('option', { name: /plan-old/ });
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(box()).toHaveValue('read plan-old.txt ');
    expect(screen.getByRole('button', { name: 'Remove plan-old.txt' })).toBeInTheDocument();
  });

  it('Escape closes the list and keeps the "@"; Enter then sends the words', async () => {
    render(tree('s3', '/work'));
    type('@pl');
    await screen.findAllByRole('option');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('option')).toBeNull();
    expect(box()).toHaveValue('@pl');
    type('a');
    expect(screen.queryByRole('listbox')).toBeNull();
    enter();
    await waitFor(() => expect(send).toHaveBeenCalledWith('s3', '@pla', [], expect.anything()));
  });

  it('a bare "@" at the end still sends on Enter', async () => {
    render(tree('s4', '/work'));
    type('see you @');
    await screen.findAllByRole('option');
    enter();
    await waitFor(() => expect(send).toHaveBeenCalledWith('s4', 'see you @', [], expect.anything()));
  });

  it('says so when nothing matches, and Enter sends', async () => {
    render(tree('s5', '/work'));
    type('@zzz');
    expect(await screen.findByText('No files match.')).toBeInTheDocument();
    enter();
    await waitFor(() => expect(send).toHaveBeenCalled());
  });

  it('stays quiet for an email address, a restored draft, and a chat whose folder is unknown', async () => {
    const view = render(tree('s6', '/work'));
    type('me@x');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.change(box(), { target: { value: 'pasted @plan', selectionStart: 12 } });
    expect(screen.queryByText('Searching…')).toBeNull();
    view.unmount();
    render(tree('s7', undefined));
    type('@pl');
    expect(screen.queryByText('Searching…')).toBeNull();
    expect(findFiles).not.toHaveBeenCalled();
  });

  it('a chat with no folder says why there is nothing to pick', async () => {
    render(tree('s8', '/home/me/.config/youcoded/No folder'));
    type('@');
    expect(await screen.findByText(/This chat has no folder/)).toBeInTheDocument();
    expect(findFiles).not.toHaveBeenCalled();
  });

  it('on a phone, which may not run the search, filters the folder listing it can read', async () => {
    findFiles.mockRejectedValue(new Error('remote-unsupported: fs:find-files'));
    const rec = (path: string) => ({ path, status: 'active' });
    listAllFiles.mockResolvedValue({ ok: true, files: [rec('plan.md'), rec('.env'), rec('/elsewhere/plan.txt'), rec('keys/plan.pem')], truncated: false });
    render(tree('s9', '/work'));
    type('@');
    await screen.findByRole('option', { name: /plan\.md/ });
    type('pl');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    expect(listAllFiles).toHaveBeenCalledTimes(1);
  });

  it('a search that fails offers to try again', async () => {
    findFiles.mockRejectedValue(new Error('nope'));
    listAllFiles.mockRejectedValueOnce(new Error('nope')).mockResolvedValue({ ok: true, files: [{ path: 'plan.md', status: 'active' }], truncated: false });
    render(tree('s10', '/work'));
    type('@');
    fireEvent.click(await screen.findByRole('button', { name: /try again/i }));
    expect(await screen.findByRole('option', { name: /plan\.md/ })).toBeInTheDocument();
  });
});

describe('a very long paste', () => {
  it.each(['native', 'claude'] as const)('becomes a card, and %s gets the words, not a file to open', async (provider) => {
    render(tree('p1', '/work', provider));
    expect(paste(LONG)).toBe(false); // the box does not take it
    expect(await screen.findByRole('button', { name: 'Remove Pasted text' })).toBeInTheDocument();
    expect(savePastedText).toHaveBeenCalledWith(LONG);
    expect(box()).toHaveValue('');
    enter();
    const sendInput = (window as any).claude.session.sendInput as ReturnType<typeof vi.fn>;
    const words = () => (provider === 'native' ? String(send.mock.calls[0]?.[1] ?? '') : sendInput.mock.calls.map((c) => c[1]).join(''));
    // Claude Code's terminal takes one line; the built-in assistant gets the lines as pasted.
    await waitFor(() => expect(words()).toContain(provider === 'native' ? 'line\nline\nline' : 'line line line'));
    await waitFor(() => expect(words().match(/line/g)).toHaveLength(1001));
    expect(words()).not.toContain(PASTE_PATH);
    if (provider === 'native') expect(send.mock.calls[0][2]).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Remove Pasted text' })).toBeNull();
  });

  it('with no copy of the words left on this screen, sends the saved file', async () => {
    writeComposerDraft('composer:p9', { text: '', attachments: ['/home/me/.cache/youcoded/pastes/youcoded-paste-9-old.txt'] });
    render(tree('p9', '/work'));
    enter();
    const old = '/home/me/.cache/youcoded/pastes/youcoded-paste-9-old.txt';
    await waitFor(() => expect(send).toHaveBeenCalledWith('p9', old, [old], expect.anything()));
  });

  it('5,000 characters or fewer is an ordinary paste', () => {
    render(tree('p2', '/work'));
    expect(paste('x'.repeat(5000))).toBe(true);
    expect(savePastedText).not.toHaveBeenCalled();
  });

  it('is not sent without: Send waits while it is being saved', async () => {
    let done!: (p: string) => void;
    savePastedText.mockReturnValue(new Promise((r) => { done = r; }));
    render(tree('p3', '/work'));
    type('summarise');
    paste(LONG);
    expect(await screen.findByRole('status')).toHaveTextContent('Adding pasted text');
    enter();
    expect(send).not.toHaveBeenCalled();
    expect(box()).toHaveValue('summarise');
    await act(async () => { done(PASTE_PATH); });
    enter();
    await waitFor(() => expect(send).toHaveBeenCalledWith('p3', expect.stringMatching(/^summarise\s+line\nline/), [], expect.anything()));
  });

  it('goes into the box when it cannot be saved: nothing is lost', async () => {
    savePastedText.mockResolvedValue(null);
    render(tree('p4', '/work'));
    paste(LONG);
    await waitFor(() => expect(box()).toHaveValue(LONG));
    expect(screen.queryByRole('button', { name: 'Remove Pasted text' })).toBeNull();
  });

  it('lands in the chat it was pasted into after a switch, and survives a reload', async () => {
    let done!: (p: string) => void;
    savePastedText.mockReturnValue(new Promise((r) => { done = r; }));
    const view = render(tree('p5', '/work'));
    paste(LONG);
    view.rerender(tree('p6', '/work'));
    await act(async () => { done(PASTE_PATH); });
    expect(screen.queryByRole('button', { name: 'Remove Pasted text' })).toBeNull();
    flushRecoveryDrafts();
    view.unmount();
    render(tree('p5', '/work'));
    expect(screen.getByRole('button', { name: 'Remove Pasted text' })).toBeInTheDocument();
  });

  it('opens to show the words, and goes back into the box', async () => {
    render(tree('p7', '/work'));
    type('look:');
    paste(LONG);
    fireEvent.click(await screen.findByRole('button', { name: 'Open Pasted text' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Put back in message box' }));
    expect(box()).toHaveValue(`look:\n${LONG}`);
    expect(screen.queryByRole('button', { name: 'Remove Pasted text' })).toBeNull();
  });

  it('from the right-click menu it becomes a card too', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { readText: vi.fn().mockResolvedValue(LONG) }, configurable: true });
    const exec = vi.fn();
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    render(tree('p8', '/work'));
    const item = buildContextMenu(box())?.find((e) => e.type === 'item' && e.id === 'paste');
    await act(async () => { await (item as any).run(); });
    expect(await screen.findByRole('button', { name: 'Remove Pasted text' })).toBeInTheDocument();
    expect(exec).not.toHaveBeenCalled();
  });
});
