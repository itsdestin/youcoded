// @vitest-environment jsdom
// The "also update YouCoded on ..." bar and when it shows.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UpdateOthersBar from '../src/renderer/components/mesh/UpdateOthersBar';

const day = 24 * 3600_000;
const device = (name: string, ageDays: number, self = false) => ({ id: name, name, platform: 'linux', lastSeen: Date.now() - ageDays * day, updatedAt: 0, schemaVersion: 1, self });
const rig = (devices: ReturnType<typeof device>[], paired: string[] = []) => {
  (window as any).claude = { mesh: { state: async () => ({ on: true, devices: paired.map((name) => ({ name })) }) }, syncSpaces: { listDevices: async () => devices } };
};
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } });
});
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('the bar about devices still to update', () => {
  it('names the others seen in the last 60 days that are not paired, until dismissed', async () => {
    rig([device('Here', 0, true), device('Laptop', 1), device('Phone', 2), device('Old', 90), device('Desk', 3)], ['desk']);
    render(<UpdateOthersBar />); await flush();
    expect(screen.getByText('Also update YouCoded on Laptop and Phone. Chats and files sync again once they are updated and paired.')).toBeTruthy();
    act(() => screen.getByRole('button', { name: 'Dismiss' }).click());
    expect(screen.queryByText(/Also update/)).toBeNull();
    cleanup(); render(<UpdateOthersBar />); await flush();
    expect(screen.queryByText(/Also update/)).toBeNull();
  });
  it('says nothing to someone with one device, or when every other one is paired', async () => {
    rig([device('Here', 0, true), device('Laptop', 1)], ['Laptop']);
    render(<UpdateOthersBar />); await flush();
    expect(screen.queryByText(/Also update/)).toBeNull();
  });
});
