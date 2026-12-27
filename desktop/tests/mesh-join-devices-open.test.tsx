// @vitest-environment jsdom
// The Devices popup between pushes: its countdown keeps moving, and closing it never cancels a join the other side may have finished.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MeshDevicesRow } from '../src/renderer/components/mesh/DevicesFlow';

const calls: string[] = [];
let current: any;
const bridge = () => ({ state: async () => current, onStateChanged: () => () => {}, onNoticesChanged: () => () => {},
  addOpen: async () => ({ ok: true }), addClose: async () => ({ ok: true }), joinCancel: async () => { calls.push('joinCancel'); return { ok: true }; } });
const base = { on: true, inSet: true, relay: 'ready', devices: [{ id: 'a', name: 'Desktop', platform: 'linux', isThis: true, online: false, lastSeenMs: null, addedBy: null, pending: false }], hosting: null, joining: null, stale: null };
afterEach(() => { cleanup(); vi.useRealTimers(); calls.length = 0; });

describe('devices popup', () => {
  it('the code countdown moves while the engine has nothing new to say', async () => {
    vi.useFakeTimers();
    current = { ...base };
    (window as any).claude = { mesh: bridge() };
    render(<MeshDevicesRow />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    fireEvent.click(screen.getByText('Devices'));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    current = { ...base, hosting: { stage: 'waiting', code: 'K7M2', expiresAtMs: Date.now() + 5 * 60_000 } };
    fireEvent.click(screen.getByRole('button', { name: 'Add a device' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByText(/Codes reset in 5m/)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 60_000); });
    expect(screen.getByText(/Codes reset in 2m/)).toBeInTheDocument();
  });
  it('closing the popup while it is Finishing does not cancel the join', async () => {
    current = { ...base, joining: { stage: 'adding', number: '123456', hostName: 'Laptop' } };
    (window as any).claude = { mesh: bridge() };
    render(<MeshDevicesRow />);
    fireEvent.click(await screen.findByText('Devices'));
    await screen.findByText(/123456/);
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(calls).not.toContain('joinCancel');
  });
});
