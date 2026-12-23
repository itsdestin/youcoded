// @vitest-environment jsdom
// Removing a project shows it is working, takes one press, and comes back if it failed.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RemoveProjectDialog } from '../src/renderer/components/project-view/RemoveProjectDialog';

afterEach(cleanup);
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

describe('RemoveProjectDialog', () => {
  it('is busy until the removal settles', async () => {
    let done!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
    const onCancel = vi.fn();
    render(<RemoveProjectDialog name="Garden" kind="folder" onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.click(button('Remove'));
    fireEvent.click(button('Removing…'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(button('Removing…').disabled).toBe(true);
    expect(button('Cancel').disabled).toBe(true);
    await act(async () => { done(); });
    expect(button('Remove').disabled).toBe(false);
  });
});
