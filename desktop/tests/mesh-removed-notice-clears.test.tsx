// @vitest-environment jsdom
// "This device was removed from your devices by X." is told once, and goes away by itself when this device has joined a set again.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import DeviceNotices from '../src/renderer/components/mesh/DeviceNotices';
import { getFloatingNotices, resetFloatingNotices } from '../src/renderer/state/floating-notices';

let inSet = false;
let poke: () => void = () => {};
let pending: Array<{ keys: string[]; kind: string; names: string[]; by: string }> = [];
beforeEach(() => {
  resetFloatingNotices(); inSet = false; poke = () => {};
  pending = [{ keys: ['removed:me'], kind: 'removed-here', names: ['Me'], by: 'Mesh A' }];
  (window as any).claude = { mesh: {
    notices: async () => { const p = pending; pending = []; return p; },
    ackNotices: async () => ({ ok: true }),
    state: async () => ({ inSet }),
    onNoticesChanged: (cb: () => void) => { poke = cb; return () => {}; },
  } };
});
afterEach(() => { cleanup(); resetFloatingNotices(); delete (window as any).claude; });

const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

describe('the removed-device notice', () => {
  it('is shown while this device is outside any set', async () => {
    render(<DeviceNotices />); await flush();
    expect(getFloatingNotices().needsYou.map((n) => n.message)).toEqual(['This device was removed from your devices by Mesh A.']);
  });
  it('closes itself once this device has joined a set again', async () => {
    render(<DeviceNotices />); await flush();
    inSet = true; poke(); await flush();
    expect(getFloatingNotices().needsYou).toEqual([]);
  });
  it('stays while the device is still outside a set after a device-list change', async () => {
    render(<DeviceNotices />); await flush();
    poke(); await flush();
    expect(getFloatingNotices().needsYou).toHaveLength(1);
  });
});
