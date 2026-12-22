// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import ImportChatsModal from '../src/renderer/components/ImportChatsModal';
import AddProjectModal from '../src/renderer/components/project-view/AddProjectModal';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); delete (window as any).claude; });

const counts = { source: 'claude' as const, found: 5, already: 2, unreadable: 1, empty: 0 };
const answer = (extra: object) => ({ ok: true, cancelled: false, counts, imported: 0, folder: '/h/YouCoded/Imported chats', ...extra });

function mount(chatImport: Record<string, unknown>, capabilities = DESKTOP_WINDOW_CAPABILITIES) {
  const api = { pick: vi.fn(async () => '/d/export.zip'), progress: vi.fn(async () => null), cancel: vi.fn(async () => {}), ...chatImport };
  (window as any).claude = { capabilities, chatImport: api, folders: { add: async () => null }, syncSpaces: { status: async () => ({ enabled: true }) } };
  return api;
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

describe('ImportChatsModal', () => {
  it('counts first, then imports only what is new and offers the folder', async () => {
    const run = vi.fn(async (_p: string, dryRun: boolean) => answer({ imported: dryRun ? 0 : 3 }));
    mount({ run });
    const onDone = vi.fn();
    render(<ImportChatsModal onClose={() => {}} onDone={onDone} />);
    click('Choose the .zip file');
    await screen.findByText('Found 5 chats from Claude.');
    expect(screen.getByText('1 chat couldn’t be read.')).toBeTruthy();
    expect(run.mock.calls).toEqual([['/d/export.zip', true]]);
    click('Import 3 chats');
    await screen.findByText('Imported 3 chats.');
    click('View chats');
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('/h/YouCoded/Imported chats'));
  });

  it('closing after an import shows the new project instead of going back to the first choice', async () => {
    mount({ run: async (_p: string, dryRun: boolean) => answer({ imported: dryRun ? 0 : 3 }) });
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(<ImportChatsModal onClose={onClose} onDone={onDone} />);
    click('Choose the .zip file');
    fireEvent.click(await screen.findByRole('button', { name: 'Import 3 chats' }));
    await screen.findByText('Imported 3 chats.');
    click('Close Import chats');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a full disk is not blamed on the file', async () => {
    mount({ run: async () => ({ ok: false, error: 'disk' }) });
    render(<ImportChatsModal onClose={() => {}} onDone={() => {}} />);
    click('Choose the .zip file');
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Choose another file' })).toBeNull();
  });

  it('a wrong file says what was expected and lets another be chosen', async () => {
    mount({ run: async () => ({ ok: false, error: 'not-export' }) });
    render(<ImportChatsModal onClose={() => {}} onDone={() => {}} />);
    click('Choose the .zip file');
    expect((await screen.findByRole('alert')).textContent).toContain('conversations.json');
    expect(screen.getByRole('button', { name: 'Choose another file' })).toBeTruthy();
  });

  it('Cancel during an import tells the computer and reports how far it got', async () => {
    let finish!: (v: unknown) => void;
    const api = mount({
      run: (_p: string, dryRun: boolean) => (dryRun ? Promise.resolve(answer({})) : new Promise((r) => { finish = r; })),
    });
    render(<ImportChatsModal onClose={() => {}} onDone={() => {}} />);
    click('Choose the .zip file');
    fireEvent.click(await screen.findByRole('button', { name: 'Import 3 chats' }));
    click('Cancel');
    expect(api.cancel).toHaveBeenCalled();
    finish({ ok: true, cancelled: true, imported: 1, folder: '/h' });
    await screen.findByText('Stopped after 1 chat.');
  });

  it('Cancel while reading goes back, and the late answer is ignored', async () => {
    let finish!: (v: unknown) => void;
    mount({ run: () => new Promise((r) => { finish = r; }) });
    render(<ImportChatsModal onClose={() => {}} onDone={() => {}} />);
    click('Choose the .zip file');
    await screen.findByText(/Reading the file/);
    click('Cancel');
    finish(answer({}));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose the .zip file' })).toBeTruthy());
    expect(screen.queryByText(/Found/)).toBeNull();
  });

  it('an unknown failure offers Try again, Report bug and Diagnose', async () => {
    mount({ run: async () => ({ ok: false, error: 'failed', detail: 'boom' }) });
    render(<ImportChatsModal onClose={() => {}} onDone={() => {}} />);
    click('Choose the .zip file');
    await screen.findByRole('alert');
    for (const name of ['Try again', 'Report bug', 'Diagnose with the assistant']) expect(screen.getByRole('button', { name })).toBeTruthy();
  });
});

describe('Add a project', () => {
  it('opens the import on the computer', () => {
    mount({});
    render(<AddProjectModal onClose={() => {}} onAdded={() => {}} />);
    click(/Import chats from ChatGPT or Claude/);
    expect(screen.getByRole('button', { name: 'Choose the .zip file' })).toBeTruthy();
  });

  it('on a phone says it is done on the computer, with nothing to press', () => {
    mount({}, REMOTE_SCREEN_CAPABILITIES);
    render(<AddProjectModal onClose={() => {}} onAdded={() => {}} />);
    expect(screen.getByText('This is done in YouCoded on your computer.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Import chats/ })).toBeNull();
  });
});
