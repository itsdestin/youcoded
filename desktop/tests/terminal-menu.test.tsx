// @vitest-environment jsdom
// Right-click in the terminal (components/use-terminal-menu.tsx).
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useTerminalMenu } from '../src/renderer/components/use-terminal-menu';

const capabilities = { nativeWindows: true };
vi.mock('../src/renderer/platform', () => ({ getCapabilities: () => capabilities, isRemoteMode: () => false }));

afterEach(() => { cleanup(); capabilities.nativeWindows = true; vi.unstubAllGlobals(); });

function setup() {
  const term = { hasSelection: () => false, selectAll: vi.fn(), paste: vi.fn(), input: vi.fn(), focus: vi.fn(), getSelection: () => '', clearSelection: vi.fn() };
  function Box() {
    const menu = useTerminalMenu({ current: term as any });
    return <div data-testid="term" onContextMenu={menu.onContextMenu}>{menu.element}</div>;
  }
  render(<Box />);
  return term;
}

describe('right-click in the terminal', () => {
  it('offers Copy (off with nothing highlighted), Paste and Select all', async () => {
    vi.stubGlobal('navigator', { clipboard: { readText: vi.fn(async () => 'a key') }, platform: 'Linux' });
    const term = setup();
    expect(fireEvent.contextMenu(screen.getByTestId('term'))).toBe(false); // the event was taken
    expect(screen.getByRole('menuitem', { name: /Copy/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('menuitem', { name: /Paste/ }));
    await waitFor(() => expect(term.paste).toHaveBeenCalledWith('a key'));
    fireEvent.contextMenu(screen.getByTestId('term'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Select all/ }));
    expect(term.selectAll).toHaveBeenCalled();
  });

  it('leaves a browser\'s own menu alone', () => {
    capabilities.nativeWindows = false;
    setup();
    expect(fireEvent.contextMenu(screen.getByTestId('term'))).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
