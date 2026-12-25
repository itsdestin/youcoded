// @vitest-environment jsdom
// The enable-sync window says it will move the folder only when the press would.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ImportProjectModal from '../src/renderer/components/ImportProjectModal';

afterEach(cleanup);
const open = (staysPut: boolean) => {
  (window as any).claude = { syncSpaces: { status: vi.fn(async () => ({ enabled: true, staysPut })) } };
  render(<ImportProjectModal sourcePath="/h/YouCoded/Projects/p" defaultName="p" onClose={() => undefined} onDone={() => undefined} />);
};

describe('the enable-sync window', () => {
  it('a folder that stays where it is: nothing about moving', async () => {
    open(true);
    expect(await screen.findByRole('button', { name: 'Enable sync' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/move/i);
  });
  it('a folder that will move says so', async () => {
    open(false);
    expect(await screen.findByText(/YouCoded will move/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Move and sync' })).toBeTruthy();
  });
  it('turning sync on fails after the move: the error box, and Try again from where the folder is now', async () => {
    const importProject = vi.fn().mockResolvedValueOnce({ ok: false, error: 'Unable to turn on sync.', path: '/h/YouCoded/Projects/p' }).mockResolvedValue({ ok: true, path: '/h/YouCoded/Projects/p' });
    (window as any).claude = { syncSpaces: { status: vi.fn(async (q?: { sourcePath: string }) => ({ enabled: true, staysPut: q?.sourcePath === '/h/YouCoded/Projects/p' })), importProject } };
    const onDone = vi.fn(); const onClose = vi.fn();
    render(<ImportProjectModal sourcePath="/h/code/p" defaultName="p" onClose={onClose} onDone={onDone} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Move and sync' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Unable to turn on sync.');
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^(Enable sync|Move and sync)$/ })).toBeNull();   // one button to go on with
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith('/h/YouCoded/Projects/p'));
    expect(importProject).toHaveBeenLastCalledWith('/h/YouCoded/Projects/p', 'p');
  });
});
