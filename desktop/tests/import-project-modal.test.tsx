// @vitest-environment jsdom
// The enable-sync window says it will move the folder only when the press would.
import { cleanup, render, screen } from '@testing-library/react';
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
});
