// @vitest-environment jsdom
// The window is frameless: every screen that stands in for the app header must still let you move and close it.
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, fireEvent, screen, act } from '@testing-library/react';
import FirstRunView from '../src/renderer/components/FirstRunView';

let close: ReturnType<typeof vi.fn>;
let openExternal: ReturnType<typeof vi.fn>;
beforeEach(() => {
  close = vi.fn(); openExternal = vi.fn();
  (window as any).claude = {
    window: { close, minimize: vi.fn(), maximize: vi.fn() },
    capabilities: { nativeWindows: true },
    shell: { openExternal },
    firstRun: { getState: async () => null, onStateChanged: (cb: unknown) => cb },
    off: vi.fn(),
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; vi.restoreAllMocks(); });

const closeWindow = () => fireEvent.click(screen.getByRole('button', { name: 'Close' }));

describe('window controls before and instead of the app header', () => {
  it('setup can be closed', async () => {
    await act(async () => { render(<FirstRunView onComplete={() => {}} />); });
    closeWindow();
    expect(close).toHaveBeenCalled();
  });
});
