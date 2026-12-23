// @vitest-environment jsdom
// The recording band has Cancel beside Stop, Escape cancels, and a cancelled recording saves nothing.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { RecordingStrip } from '../src/renderer/recording/RecordingStrip';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

afterEach(cleanup);
const rec = (extra: any = {}) => ({ phase: 'recording' as const, level: 0.2, seconds: 3, micSilent: false, stop: vi.fn(async () => {}), cancel: vi.fn(), ...extra });

describe('the recording band', () => {
  it('has Stop and Cancel; Cancel throws the recording away', () => {
    const r = rec(); render(<RecordingStrip rec={r} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(r.cancel).toHaveBeenCalledTimes(1); expect(r.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(r.stop).toHaveBeenCalledTimes(1);
  });
  it('Escape cancels, and the same press does not reach the chat\u2019s stop-the-reply key', () => {
    const r = rec(); render(<EscCloseProvider><RecordingStrip rec={r} /></EscCloseProvider>);
    const press = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(press); });
    expect(r.cancel).toHaveBeenCalledTimes(1);
    expect(press.defaultPrevented).toBe(true);
  });
  it('while saving there is nothing to cancel', () => {
    const r = rec({ phase: 'saving' }); render(<EscCloseProvider><RecordingStrip rec={r} /></EscCloseProvider>);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(r.cancel).not.toHaveBeenCalled();
  });
  it('a recording that could not be saved offers Try again and Discard, naming a full disk', () => {
    const retry = vi.fn(async () => {}); const discard = vi.fn();
    render(<RecordingStrip rec={rec({ phase: 'idle', unsaved: { error: 'The recording could not be saved: ENOSPC.' }, retry, discard })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('there is not enough space');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(retry).toHaveBeenCalledTimes(1); expect(discard).toHaveBeenCalledTimes(1);
  });
});
