// @vitest-environment jsdom
// Mesh Join on the phone: the camera is read by the app's own native scanner, not the page's getUserMedia.
// WHY (2026-12-07): the phone's web view refuses page camera access, so the page-side scanner always fell back to typing.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/react';
import React from 'react';

const host = { has: false, invoke: vi.fn() };
vi.mock('../src/renderer/android-local-bridge', () => ({
  hasAndroidHost: () => host.has,
  invokeAndroidHost: (...a: unknown[]) => host.invoke(...a),
}));
import { CameraScan, canScan, codeFromScan } from '../src/renderer/components/mesh/CameraScan';

beforeEach(() => { cleanup(); host.has = false; host.invoke = vi.fn(); });

describe('CameraScan on the phone', () => {
  it('asks the phone for a Mesh scan and hands the text up', async () => {
    host.has = true; host.invoke.mockResolvedValue({ url: 'youcoded-pair:ABCD-EFGH' });
    const onCode = vi.fn(); const onUnavailable = vi.fn();
    render(<CameraScan onCode={onCode} onUnavailable={onUnavailable} />);
    await waitFor(() => expect(onCode).toHaveBeenCalledWith('youcoded-pair:ABCD-EFGH'));
    expect(host.invoke).toHaveBeenCalledWith('android:scan-qr', { kind: 'mesh-device' });
    expect(onUnavailable).not.toHaveBeenCalled();
    // the same cleaning a typed code gets
    expect(codeFromScan('youcoded-pair:ABCD-EFGH')).toBe('ABCD-EFGH');
  });
  it('cancel (null) lands on typing', async () => {
    host.has = true; host.invoke.mockResolvedValue({ url: null });
    const onCode = vi.fn(); const onUnavailable = vi.fn();
    render(<CameraScan onCode={onCode} onUnavailable={onUnavailable} />);
    await waitFor(() => expect(onUnavailable).toHaveBeenCalled());
    expect(onCode).not.toHaveBeenCalled();
  });
  it('a phone that errors lands on typing', async () => {
    host.has = true; host.invoke.mockRejectedValue(new Error('x'));
    const onUnavailable = vi.fn();
    render(<CameraScan onCode={vi.fn()} onUnavailable={onUnavailable} />);
    await waitFor(() => expect(onUnavailable).toHaveBeenCalled());
  });
  it('a result arriving after the screen left is ignored', async () => {
    host.has = true; let done!: (v: unknown) => void; host.invoke.mockReturnValue(new Promise((r) => { done = r; }));
    const onCode = vi.fn(); const onUnavailable = vi.fn();
    const { unmount } = render(<CameraScan onCode={onCode} onUnavailable={onUnavailable} />);
    unmount(); done({ url: 'youcoded-pair:X' }); await Promise.resolve(); await Promise.resolve();
    expect(onCode).not.toHaveBeenCalled(); expect(onUnavailable).not.toHaveBeenCalled();
  });
  it('without the phone bridge (a browser) the phone path is never used', () => {
    host.has = false;
    const onUnavailable = vi.fn();
    render(<CameraScan onCode={vi.fn()} onUnavailable={onUnavailable} />);
    expect(host.invoke).not.toHaveBeenCalled();
    expect(canScan()).toBe(false); // jsdom has no BarcodeDetector: typing, as on desktop today
    expect(onUnavailable).toHaveBeenCalled();
  });
  it('the phone can scan whatever its web view lacks', () => { host.has = true; expect(canScan()).toBe(true); });
});
