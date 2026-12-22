// @vitest-environment jsdom
// Recordings (card 267 task 10, review 2026-12-13 MUST 3): the band has Cancel beside Stop, and Escape cancels; a cancelled recording saves nothing.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { RecordingStrip } from '../src/renderer/recording/RecordingStrip';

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
  it('Escape cancels', () => {
    const r = rec(); render(<RecordingStrip rec={r} />);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(r.cancel).toHaveBeenCalledTimes(1);
  });
  it('while saving there is nothing to cancel', () => {
    const r = rec({ phase: 'saving' }); render(<RecordingStrip rec={r} />);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(r.cancel).not.toHaveBeenCalled();
  });
});
