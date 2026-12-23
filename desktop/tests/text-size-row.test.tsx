// @vitest-environment jsdom
// Appearance's "Text size": the app's zoom, on the computer only (from a phone it would resize the computer's screen).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { TextSizeRow } from '../src/renderer/components/appearance/TextSizeRow';
import { ZOOM_CHANGED } from '../src/renderer/hooks/useZoomControls';

afterEach(() => { cleanup(); delete (window as any).claude; delete (window as any).__PLATFORM__; });

const zoom = () => ({ get: vi.fn(async () => 100), zoomIn: vi.fn(async () => 112), zoomOut: vi.fn(async () => 89), reset: vi.fn(async () => 100) });

describe('TextSizeRow', () => {
  it('makes text bigger, and follows the keyboard zoom', async () => {
    const fake = zoom();
    (window as any).__PLATFORM__ = 'electron';
    (window as any).claude = { zoom: fake };
    render(<TextSizeRow />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Bigger text' })); });
    expect(fake.zoomIn).toHaveBeenCalled();
    screen.getByText('112%');
    act(() => { window.dispatchEvent(new CustomEvent(ZOOM_CHANGED, { detail: 144 })); });
    screen.getByText('144%');
  });
  it('is not offered on a phone', () => {
    (window as any).__PLATFORM__ = 'android';
    (window as any).claude = { zoom: zoom() };
    render(<TextSizeRow />);
    expect(screen.queryByText('Text size')).toBeNull();
  });
});
