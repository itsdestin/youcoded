// @vitest-environment jsdom
// The "+ Add file" Move/Copy dialog: destination naming, the choice (Move hidden on Android), and one collision prompt
// per batch with Keep both as the default.

// Clicks use RTL's fireEvent; @testing-library/user-event is not a dependency here.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ImportFileDialog } from '../src/renderer/components/project-view/ImportFileDialog';

vi.mock('../src/renderer/platform', () => ({ getPlatform: () => 'electron', isAndroid: vi.fn(() => false), isRemoteMode: () => false }));
import { isAndroid } from '../src/renderer/platform';

const base = {
  sources: ['/home/d/Downloads/budget.xlsx'],
  destDir: '/home/d/proj/docs',
  destLabel: 'docs/',
  onConfirm: vi.fn(),
  onCancel: vi.fn(),
};

describe('ImportFileDialog', () => {
  // RTL doesn't auto-unmount between tests within one file; without this, each
  // render() piles onto the previous test's DOM and role/text queries see
  // duplicates.
  afterEach(cleanup);

  it('while the files copy, says so and cannot be pressed again or closed', () => {
    const onConfirm = vi.fn(); const onCancel = vi.fn();
    render(<ImportFileDialog {...base} onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: /^Copy$/ }));
    const pressed = screen.getByRole('button', { name: 'Copying…' }) as HTMLButtonElement;
    fireEvent.click(pressed);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(pressed.disabled).toBe(true);
    for (const name of [/^Move$/, /^Cancel$/]) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('names the destination folder so the target is never a guess', () => {
    render(<ImportFileDialog {...base} />);
    expect(screen.getByText(/docs\//)).toBeTruthy();
  });

  it('offers Move and Copy on desktop', () => {
    render(<ImportFileDialog {...base} />);
    expect(screen.getByRole('button', { name: /^Move$/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Copy$/ })).toBeTruthy();
  });

  it('hides Move on Android, where the picker already copied the file', () => {
    // Android's picker hands over a temp copy, so "Move" would delete the copy and leave the original.
    vi.mocked(isAndroid).mockReturnValue(true);
    render(<ImportFileDialog {...base} />);
    expect(screen.queryByRole('button', { name: /^Move$/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^Copy$/ })).toBeTruthy();
    vi.mocked(isAndroid).mockReturnValue(false);
  });

  it('hides Move for a file sent from a phone, which is already a temp copy', () => {
    render(<ImportFileDialog {...base} sources={['/tmp/claude-desktop-uploads/1797985657741-a.png']} />);
    expect(screen.queryByRole('button', { name: /^Move$/ })).toBeNull();
    expect(screen.getByText(/^Copy this file into/)).toBeTruthy();
  });

  it('confirms with the chosen mode', async () => {
    const onConfirm = vi.fn();
    render(<ImportFileDialog {...base} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole('button', { name: /^Copy$/ }));
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ mode: 'copy' }));
  });

  it('NAMES the colliding files, not just a count', () => {
    // Replace applies to the whole batch and main refuses anything unlisted, so every file to be overwritten is shown.
    render(
      <ImportFileDialog
        {...base}
        sources={['/a/notes.md', '/a/todo.md']}
        collisions={['notes.md', 'todo.md']}
      />,
    );
    expect(screen.getByText('notes.md')).toBeTruthy();
    expect(screen.getByText('todo.md')).toBeTruthy();
  });

  it('caps the named list so a huge batch cannot push the buttons off screen', () => {
    const many = Array.from({ length: 12 }, (_, i) => `f${i}.md`);
    render(<ImportFileDialog {...base} sources={many.map((n) => `/a/${n}`)} collisions={many} />);
    expect(screen.getByText('f0.md')).toBeTruthy();
    expect(screen.getByText(/and 4 more/)).toBeTruthy();
    expect(screen.queryByText('f11.md')).toBeNull();
    // The choice itself must still be reachable.
    // The choice is the shared tab strip (one tab per choice).
    expect(screen.getByRole('tab', { name: /Replace/i })).toBeTruthy();
  });

  it('asks about collisions once for a batch, with apply-to-all', async () => {
    const onConfirm = vi.fn();
    render(
      <ImportFileDialog
        {...base}
        sources={['/a/notes.md', '/a/todo.md']}
        collisions={['notes.md', 'todo.md']}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByText(/2 files already exist/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Replace/i }));
    fireEvent.click(screen.getByRole('tab', { name: /Keep both/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Copy$/ }));
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'copy', onCollision: 'keep-both' }),
    );
  });
});
