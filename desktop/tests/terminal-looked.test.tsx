// @vitest-environment jsdom
// "Somebody is looking at this terminal" = it is the one on screen AND its window is in front.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { useTerminalLooked } from '../src/renderer/hooks/useTerminalLooked';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('useTerminalLooked', () => {
  it('says so only while shown in a focused window', () => {
    const said: boolean[] = [];
    (window as any).claude = { session: { terminalLooked: (_id: string, looking: boolean) => said.push(looking) } };
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const view = renderHook((visible: boolean) => useTerminalLooked('s', visible), { initialProps: false });
    window.dispatchEvent(new Event('focus'));
    expect(said).toEqual([]);
    view.rerender(true);
    focus.mockReturnValue(true); window.dispatchEvent(new Event('focus'));
    focus.mockReturnValue(false); window.dispatchEvent(new Event('blur'));
    view.rerender(false);
    expect(said).toEqual([false, true, false, false]);
  });
});
