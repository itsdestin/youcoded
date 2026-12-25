// @vitest-environment jsdom
// The two places besides Add a project that open the chat importer, and where "View chats" lands.
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import ResumeBrowser from '../src/renderer/components/ResumeBrowser';
import ImportChatsButton from '../src/renderer/components/ImportChatsButton';
import { SHOW_PROJECT_EVENT, takeRequestedProject } from '../src/renderer/state/show-project';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

beforeAll(() => {
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
afterEach(() => { cleanup(); delete (window as any).claude; });

const quiet = (): any => new Proxy(() => Promise.resolve(undefined), { get: (_t, k) => (k === 'then' ? undefined : quiet()) });
function mock(capabilities: object, extra: object = {}) {
  const base: Record<string, any> = { capabilities, session: { browse: async () => [] }, folders: { list: async () => [] }, on: new Proxy({}, { get: () => () => () => {} }), off: () => {}, ...extra };
  (window as any).claude = new Proxy(base, { get: (o, k) => (k in o ? o[k as string] : quiet()) });
}
const BUTTON = 'Import chats from ChatGPT or Claude';

describe('Resume with nothing to show', () => {
  it('offers the import on the computer', async () => {
    mock(DESKTOP_WINDOW_CAPABILITIES);
    render(<ResumeBrowser open onClose={() => {}} onResume={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: BUTTON }));
    expect(await screen.findByRole('button', { name: 'Choose the .zip file' })).toBeTruthy();
  });

  it('still says where imported chats are when a search finds only hidden finished chats', async () => {
    mock(DESKTOP_WINDOW_CAPABILITIES, {
      folders: { list: async () => [{ path: '/h/Imported chats', nickname: 'Imported chats' }] },
      session: { browse: async () => [{ sessionId: 's1', name: 'tax notes', projectPath: '/p', projectSlug: 'p', lastModified: 1, size: 1, flags: { complete: true } }] },
    });
    render(<ResumeBrowser open onClose={() => {}} onResume={vi.fn()} />);
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'tax' } });
    await screen.findByText(/completed session is hidden/);
    expect(await screen.findByText('Chats you imported are in Projects, under Imported chats.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull();
  });

  it('does not offer it over remote access', async () => {
    mock(REMOTE_SCREEN_CAPABILITIES);
    render(<ResumeBrowser open onClose={() => {}} onResume={vi.fn()} />);
    await screen.findByText('No previous sessions found');
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull();
  });
});

describe('a search with imported chats', () => {
  it('has a button that opens that project', async () => {
    mock(DESKTOP_WINDOW_CAPABILITIES, { folders: { list: async () => [{ path: '/h/Imported chats', nickname: 'Imported chats' }] } });
    const shown = vi.fn();
    window.addEventListener(SHOW_PROJECT_EVENT, shown);
    render(<ResumeBrowser open onClose={() => {}} onResume={vi.fn()} />);
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'bread' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Open imported chats' }));
    expect(shown).toHaveBeenCalled();
    expect(takeRequestedProject()).toBe('/h/Imported chats');
    window.removeEventListener(SHOW_PROJECT_EVENT, shown);
  });
});

describe('after importing', () => {
  it('asks the app to show the imported folder', async () => {
    const counts = { source: 'claude', found: 1, already: 0, unreadable: 0, empty: 0 };
    mock(DESKTOP_WINDOW_CAPABILITIES, {
      chatImport: { pick: async () => '/d/x.zip', progress: async () => null, cancel: async () => {}, run: async (_p: string, dry: boolean) => ({ ok: true, cancelled: false, counts, imported: dry ? 0 : 1, folder: '/h/Imported chats' }) },
    });
    const shown = vi.fn();
    window.addEventListener(SHOW_PROJECT_EVENT, shown);
    render(<ImportChatsButton>{(open) => <button onClick={open}>go</button>}</ImportChatsButton>);
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Choose the .zip file' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Import 1 chat' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View chats' }));
    await waitFor(() => expect(shown).toHaveBeenCalled());
    expect(takeRequestedProject()).toBe('/h/Imported chats');
    expect(takeRequestedProject()).toBeUndefined();
    window.removeEventListener(SHOW_PROJECT_EVENT, shown);
  });
});
