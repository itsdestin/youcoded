// @vitest-environment jsdom
// "Somebody is looking at this terminal" = it is on screen, its window is in front, and somebody just did something.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { useTerminalLooked } from '../src/renderer/hooks/useTerminalLooked';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('useTerminalLooked', () => {
  it('says so on showing and on a sign of somebody, never by itself or behind another window', () => {
    vi.useFakeTimers();
    const said = vi.fn();
    (window as any).claude = { session: { terminalLooked: said } };
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const view = renderHook((visible: boolean) => useTerminalLooked('s', visible), { initialProps: false });
    window.dispatchEvent(new Event('pointermove'));
    expect(said).not.toHaveBeenCalled();
    view.rerender(true);
    expect(said).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600_000);
    expect(said).toHaveBeenCalledTimes(1);   // left in front with nobody there
    window.dispatchEvent(new Event('keydown')); window.dispatchEvent(new Event('pointermove'));
    expect(said).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3000); focus.mockReturnValue(false);
    window.dispatchEvent(new Event('pointermove'));
    expect(said).toHaveBeenCalledTimes(2);
    view.rerender(false); focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(said).toHaveBeenCalledTimes(2);
  });
});
