// @vitest-environment jsdom
// Settings -> Specialists: New / Edit / Delete / Make a copy, and what each state shows.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor, within, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import SpecialistsSection from '../src/renderer/components/SpecialistsSection';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import type { SpecialistDefinitionView } from '../src/shared/types';

afterEach(() => { cleanup(); delete (window as any).claude; });

const view = (over: Partial<SpecialistDefinitionView>): SpecialistDefinitionView => ({
  id: 'x', displayName: 'X', description: 'd', charter: 'read-only', allowedTools: ['Read'], source: 'builtin',
  grantScope: 'builtin', warnings: [], offered: true, ...over,
});
const DEFINITIONS = [
  view({ id: 'worker', displayName: 'Worker', charter: 'read-write', allowedTools: ['Read', 'Edit', 'Bash'] }),
  view({ id: 'docs', displayName: 'Docs Writer', source: 'personal', grantScope: 'user', path: '/p/docs.md', warnings: ['model: "banana" isn’t recognized'] }),
  view({ id: 'lint', displayName: 'Linter', source: 'claude-code', grantScope: 'user', path: '/c/lint.md' }),
];

function mockClaude(over: Record<string, any> = {}, capabilities = DESKTOP_WINDOW_CAPABILITIES) {
  const specialists = {
    list: vi.fn().mockResolvedValue({ definitions: DEFINITIONS, skipped: [], folders: { personal: '/p', claudeUser: '/c' } }),
    getDelegatedModels: vi.fn().mockResolvedValue({ budget: null, frontier: null }),
    setDelegatedModel: vi.fn(),
    read: vi.fn().mockResolvedValue({ ok: true, draft: { name: 'Docs Writer', description: 'Writes docs.', instructions: 'Write.', access: 'read-only', model: 'budget' } }),
    save: vi.fn().mockResolvedValue({ ok: true, id: 'editor' }),
    delete: vi.fn().mockResolvedValue({ ok: true }),
    ...over,
  };
  (window as any).claude = {
    specialists,
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    shell: { openPath: vi.fn() },
    capabilities,
  };
  return specialists;
}

const row = async (id: string) => within(await screen.findByTestId(`specialist-row-${id}`));
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('which rows can be changed', () => {
  it('built-ins can be copied, yours edited and deleted, Claude Code agents neither', async () => {
    mockClaude();
    render(<SpecialistsSection cwd="ui-actions" />);
    expect((await row('worker')).getByRole('button', { name: 'Make a copy' })).toBeInTheDocument();
    expect((await row('docs')).getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect((await row('docs')).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    // The loader's warning still sits on the row.
    expect((await row('docs')).getByText('model: "banana" isn’t recognized')).toBeInTheDocument();
    expect((await row('lint')).getAllByRole('button')).toHaveLength(1); // the row's own expander
    expect(button('New specialist')).toBeEnabled();
  });

  it('a screen watching the computer gets no editing, only where to do it', async () => {
    mockClaude({}, REMOTE_SCREEN_CAPABILITIES);
    render(<SpecialistsSection cwd="ui-remote" />);
    await screen.findByText('Add or edit specialists on the desktop app.');
    for (const name of ['New specialist', 'Edit', 'Delete', 'Make a copy']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });
});

describe('the form', () => {
  it('creates with what was typed, then re-reads the list and closes', async () => {
    const api = mockClaude();
    render(<SpecialistsSection cwd="ui-new" />);
    await screen.findByTestId('specialist-row-docs');
    fireEvent.click(button('New specialist'));
    type('Name', 'Editor');
    type('When to use it', 'Proofreading.');
    type('Instructions', 'Find typos.');
    fireEvent.click(screen.getByRole('radio', { name: 'Can edit' }));
    expect(screen.getByText('Changes files in the folder it is hired for. Cannot run commands.')).toBeInTheDocument();
    // One form at a time.
    expect((await row('docs')).getByRole('button', { name: 'Edit' })).toBeDisabled();
    fireEvent.click(button('Add specialist'));
    await waitFor(() => expect(screen.queryByTestId('specialist-editor')).toBeNull());
    expect(api.save).toHaveBeenCalledWith({ name: 'Editor', description: 'Proofreading.', instructions: 'Find typos.', access: 'can-edit', model: 'budget', cwd: 'ui-new' });
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('a taken name is said under the name field; a failed save keeps the text and offers Try again', async () => {
    const save = vi.fn()
      .mockResolvedValueOnce({ ok: false, field: 'name', error: 'A specialist called “Worker” already exists. Choose another name.' })
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce({ ok: true, id: 'w' });
    mockClaude({ save });
    render(<SpecialistsSection cwd="ui-errors" />);
    await screen.findByTestId('specialist-row-docs');
    fireEvent.click(button('New specialist'));
    type('Name', 'Worker');
    type('Instructions', 'Keep me.');
    fireEvent.click(button('Add specialist'));
    await screen.findByText(/already exists/);

    type('Name', 'Worker two');
    expect(screen.queryByText(/already exists/)).toBeNull();
    fireEvent.click(button('Add specialist'));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('disk full')).toBeInTheDocument();
    // A Refresh while the form is open redraws the list, not the typed text.
    fireEvent.click(button('Refresh'));
    await screen.findByTestId('specialist-row-docs');
    expect(screen.getByLabelText('Instructions')).toHaveValue('Keep me.');
    fireEvent.click(button('Add specialist'));
    await waitFor(() => expect(screen.queryByTestId('specialist-editor')).toBeNull());
    expect(save).toHaveBeenCalledTimes(3);
  });

  it('Edit loads the specialist’s words into its row and saves to the same one', async () => {
    const api = mockClaude();
    render(<SpecialistsSection cwd="ui-edit" />);
    fireEvent.click((await row('docs')).getByRole('button', { name: 'Edit' }));
    expect(await screen.findByDisplayValue('Writes docs.')).toBeInTheDocument();
    expect(screen.queryByTestId('specialist-row-docs')).toBeNull();
    fireEvent.click(button('Save'));
    await waitFor(() => expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'docs' })));
    await screen.findByTestId('specialist-row-docs');
  });

  it('an edit whose file has gone keeps the form and the text on screen', async () => {
    const api = mockClaude();
    render(<SpecialistsSection cwd="ui-edit-gone" />);
    fireEvent.click((await row('docs')).getByRole('button', { name: 'Edit' }));
    await screen.findByDisplayValue('Writes docs.');
    api.list.mockResolvedValue({ definitions: DEFINITIONS.filter((d) => d.id !== 'docs'), skipped: [], folders: { personal: '/p', claudeUser: '/c' } });
    fireEvent.click(button('Refresh'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    expect(await screen.findByDisplayValue('Writes docs.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New specialist' })).toBeNull();
  });

  it('Make a copy starts a new one named "… copy" and says a copied command runner still runs commands', async () => {
    const api = mockClaude({ read: vi.fn().mockResolvedValue({ ok: true, draft: { name: 'Worker', description: 'Does work.', instructions: 'Work.', access: 'can-edit', model: 'budget' } }) });
    render(<SpecialistsSection cwd="ui-copy" />);
    fireEvent.click((await row('worker')).getByRole('button', { name: 'Make a copy' }));
    expect(await screen.findByDisplayValue('Worker copy')).toBeInTheDocument();
    expect(screen.getByText('Changes files in the folder it is hired for, and runs commands.')).toBeInTheDocument();
    fireEvent.click(button('Add specialist'));
    await waitFor(() => expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ copyOf: 'worker', name: 'Worker copy' })));
    expect(api.save.mock.calls[0][0]).not.toHaveProperty('id');
  });

  it('a slow read for a form since closed never lands in the next one', async () => {
    const answers: ((v: unknown) => void)[] = [];
    mockClaude({ read: vi.fn(() => new Promise((resolve) => { answers.push(resolve); })) });
    render(<SpecialistsSection cwd="ui-stale-read" />);
    fireEvent.click((await row('docs')).getByRole('button', { name: 'Edit' }));
    fireEvent.click(button('Stop editing'));
    fireEvent.click((await row('worker')).getByRole('button', { name: 'Make a copy' }));
    const draft = (name: string) => ({ ok: true, draft: { name, description: 'd', instructions: 'i', access: 'read-only', model: 'budget' } });
    await act(async () => { answers[0](draft('Docs Writer')); });
    expect(screen.queryByDisplayValue(/Docs Writer/)).toBeNull();
    await act(async () => { answers[1](draft('Worker')); });
    expect(screen.getByLabelText('Name')).toHaveValue('Worker copy');
  });

  it('shows loading, then why the words could not be read, with Try again', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'That specialist’s file is no longer there.' })
      .mockReturnValue(new Promise(() => {}));
    mockClaude({ read });
    render(<SpecialistsSection cwd="ui-read-failed" />);
    fireEvent.click((await row('docs')).getByRole('button', { name: 'Edit' }));
    const alert = await screen.findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/Loading the specialist…/)).toBeInTheDocument();
  });
});

describe('delete', () => {
  it('asks first, says it goes to the trash, and only then deletes', async () => {
    const api = mockClaude({ delete: vi.fn().mockResolvedValueOnce({ ok: false, error: 'no trash here' }).mockResolvedValue({ ok: true }) });
    render(<SpecialistsSection cwd="ui-delete" />);
    fireEvent.click((await row('docs')).getByRole('button', { name: 'Delete' }));
    expect(api.delete).not.toHaveBeenCalled();
    expect(screen.getByText(/Delete Docs Writer\? Its file moves to this .*trash\./)).toBeInTheDocument();
    fireEvent.click(button('Delete specialist'));
    expect(await screen.findByText('no trash here')).toBeInTheDocument();
    fireEvent.click(button('Try again'));
    await waitFor(() => expect(screen.queryByText(/Delete Docs Writer\?/)).toBeNull());
    expect(api.delete).toHaveBeenLastCalledWith('docs', 'ui-delete');
  });

  it('Cancel leaves it alone', async () => {
    const api = mockClaude();
    render(<SpecialistsSection cwd="ui-delete-cancel" />);
    fireEvent.click((await row('docs')).getByRole('button', { name: 'Delete' }));
    fireEvent.click(button('Cancel'));
    expect(screen.queryByText(/Delete Docs Writer\?/)).toBeNull();
    expect(api.delete).not.toHaveBeenCalled();
  });
});
