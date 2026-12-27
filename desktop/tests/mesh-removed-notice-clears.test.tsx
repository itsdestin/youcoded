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
  it('a device-list change that arrives while a check is still running is not lost: the notice still closes', async () => {
    // WHY a list: several parts of the notices host (clock check, re-pair and same-wifi asks) also ask for the state, so more than one question is waiting at once; release answers them all.
    const waiting: Array<() => void> = [];
    const release = (): void => { while (waiting.length) waiting.shift()!(); };
    (window as any).claude.mesh.state = () => new Promise((r) => { waiting.push(() => r({ inSet })); });
    render(<DeviceNotices />); await flush();                  // first pass is waiting for the answer to "is this device in a set?"
    inSet = true; poke(); release(); await flush();             // the device joins, and the poke lands mid-pass
    release(); await flush();
    expect(getFloatingNotices().needsYou).toEqual([]);
  });
  it('a host with no state call does not throw: the notice just stays, and later notices are still shown', async () => {
    const acked: string[][] = [];
    (window as any).claude.mesh.ackNotices = async (k: string[]) => { acked.push(k); return { ok: true }; };
    delete (window as any).claude.mesh.state;
    render(<DeviceNotices />); await flush();
    pending = [{ keys: ['added:x'], kind: 'added', names: ['Laptop'], by: 'Phone' }];
    poke(); await flush();
    expect(getFloatingNotices().needsYou).toHaveLength(1);   // the removed notice stays
    expect(acked).toContainEqual(['added:x']);                // and the new notice was still handled
  });
  it('a failing state call does not stop the notice from being shown, and a later poke can still close it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    (window as any).claude.mesh.state = async () => { throw new Error('no answer'); };
    render(<DeviceNotices />); await flush();
    expect(getFloatingNotices().needsYou).toHaveLength(1);
    (window as any).claude.mesh.state = async () => ({ inSet: true });
    poke(); await flush();
    expect(getFloatingNotices().needsYou).toEqual([]);
    warn.mockRestore();
  });
});
