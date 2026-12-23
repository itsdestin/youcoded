// @vitest-environment jsdom
// The "Earlier versions" dialog: what a tap on Restore does (file-versions.test.ts covers the copies).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { FileVersionsDialog } from '../src/renderer/components/artifact-views/FileVersionsDialog';

const version = { id: 'v1', at: Date.now(), reason: 'assistant' as const, bytes: 10, chatName: 'Tidy the notes' };

function mount(restoreVersion: ReturnType<typeof vi.fn>, list: object = { ok: true, versions: [version], missing: false, excluded: false }) {
  const onClose = vi.fn();
  const onRestored = vi.fn();
  (window as any).claude = { artifacts: { versions: vi.fn(async () => list), restoreVersion } };
  render(<FileVersionsDialog open onClose={onClose} onRestored={onRestored} projectRoot="/p" artifactId="notes.md" fileName="notes.md" />);
  return { onClose, onRestored };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Earlier versions dialog', () => {
  it('names the chat as a chat, so the line cannot read as an instruction', async () => {
    mount(vi.fn());
    expect(await screen.findByText('Before the chat “Tidy the notes” changed it')).toBeTruthy();
  });

  it('restores on one tap, then closes and refreshes the file', async () => {
    const restore = vi.fn(async () => ({ ok: true }));
    const { onClose, onRestored } = mount(restore);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(onRestored).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    expect(restore).toHaveBeenCalledWith('/p', 'notes.md', 'v1', undefined);
  });

  it('asks first for a settings file, and a No writes nothing', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const restore = vi.fn(async () => ({ ok: false, needsConfirm: true, path: '/p/.env' }));
    const { onRestored } = mount(restore);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toContain('Restore it anyway?');
    expect(restore).toHaveBeenCalledTimes(1);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('keeps the dialog open with the reason and Try again when a restore fails', async () => {
    const restore = vi.fn(async () => ({ ok: false, message: 'The disk is full.' }));
    const { onClose } = mount(restore);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('The disk is full.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('offers Recreate for a file that is gone, and no button for a copy too large to keep', async () => {
    mount(vi.fn(), { ok: true, versions: [version, { ...version, id: 'v2', tooLarge: true, bytes: 30_000_000 }], missing: true, excluded: false });
    expect(await screen.findAllByRole('button', { name: 'Recreate' })).toHaveLength(1);
    expect(screen.getByText(/Too large to keep/)).toBeTruthy();
  });
});

describe('a restore that fails for an unknown reason', () => {
  it('offers Report bug as well as Try again; a known reason does not', async () => {
    mount(vi.fn(async () => ({ ok: false, message: "YouCoded couldn't restore this version." })));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByRole('button', { name: 'Report bug' })).toBeTruthy();
    cleanup();
    mount(vi.fn(async () => ({ ok: false, message: 'The disk is full.' })));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('The disk is full.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Report bug' })).toBeNull();
  });
});
