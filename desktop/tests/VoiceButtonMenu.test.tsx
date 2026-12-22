// @vitest-environment jsdom
// Recordings (card 267 task 10): the menu on the microphone (approved: right-click or long-press; Speech to text, Attach a recording).
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { VoiceButton } from '../src/renderer/components/VoiceButton';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

afterEach(() => { cleanup(); vi.useRealTimers(); });
function mic(extra: Record<string, unknown> = {}) {
  const h = { onStart: vi.fn(), onStop: vi.fn(), onDownload: vi.fn(), onRecheck: vi.fn(), onClearError: vi.fn(), onAttachRecording: vi.fn() };
  render(<EscCloseProvider><VoiceButton phase="idle" readiness={{ state: 'ready', engine: 'x' }} level={0} seconds={0} error={null} {...h} {...extra} /></EscCloseProvider>);
  return { ...h, button: screen.getByRole('button', { name: /Speak your message|Stop listening/ }) };
}

describe('the microphone menu', () => {
  it('right-click opens exactly the two approved choices, and starting to listen is not one of them until picked', () => {
    const m = mic();
    fireEvent.contextMenu(m.button);
    const items = screen.getAllByRole('menuitem').map((x) => x.textContent);
    expect(items).toEqual(['Speech to text', 'Attach a recording']);
    expect(m.onStart).not.toHaveBeenCalled();
  });
  it('Attach a recording starts the recorder and closes the menu', () => {
    const m = mic();
    fireEvent.contextMenu(m.button);
    fireEvent.click(screen.getByRole('menuitem', { name: /Attach a recording/ }));
    expect(m.onAttachRecording).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });
  it('Speech to text does what tapping the mic does', () => {
    const m = mic();
    fireEvent.contextMenu(m.button);
    fireEvent.click(screen.getByRole('menuitem', { name: /Speech to text/ }));
    expect(m.onStart).toHaveBeenCalledTimes(1);
  });
  it('a half-second press with a finger opens the menu and does not also start listening; a quick tap still does', () => {
    vi.useFakeTimers();
    const m = mic();
    fireEvent.pointerDown(m.button, { pointerType: 'touch' });
    act(() => { vi.advanceTimersByTime(600); });
    fireEvent.pointerUp(m.button, { pointerType: 'touch' });
    fireEvent.click(m.button);
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
    expect(m.onStart).not.toHaveBeenCalled();
    cleanup();
    const q = mic();
    fireEvent.pointerDown(q.button, { pointerType: 'touch' });
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.pointerUp(q.button, { pointerType: 'touch' });
    fireEvent.click(q.button);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(q.onStart).toHaveBeenCalledTimes(1);
  });
  it('Escape closes it', () => {
    const m = mic();
    fireEvent.contextMenu(m.button);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(screen.queryByRole('menu')).toBeNull();
  });
  it('where recording is not available (a paired phone, a remote browser) there is no menu at all', () => {
    const m = mic({ onAttachRecording: undefined });
    fireEvent.contextMenu(m.button);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  // Review 2026-12-13, MUST 1: one microphone user at a time.
  it('while voice typing is listening, Attach a recording is greyed out and does nothing', () => {
    const m = mic({ phase: 'listening' });
    fireEvent.contextMenu(m.button);
    const item = screen.getByRole('menuitem', { name: /Attach a recording/ });
    expect(item).toBeDisabled();
    fireEvent.click(item);
    expect(m.onAttachRecording).not.toHaveBeenCalled();
  });
  // Item 11: a long-press that ended without a click (menu closed another way) must not swallow the next real tap.
  it('a long-press whose click never came does not swallow the next tap', () => {
    vi.useFakeTimers();
    const m = mic();
    fireEvent.pointerDown(m.button, { pointerType: 'touch' });
    act(() => { vi.advanceTimersByTime(600); });
    fireEvent.pointerUp(m.button, { pointerType: 'touch' });
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.pointerDown(m.button, { pointerType: 'mouse' });
    fireEvent.click(m.button);
    expect(m.onStart).toHaveBeenCalledTimes(1);
  });
});
