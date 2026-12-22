// @vitest-environment jsdom
// The Connect-to-Desktop card must remove its connection-mode listener on unmount (React ignores an
// unsubscribe returned from .then).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';

const subs = { added: 0, removed: 0 };
vi.mock('../src/renderer/platform', async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    onConnectionModeChange: (cb: any) => {
      subs.added++;
      const unsub = real.onConnectionModeChange(cb);
      return () => { subs.removed++; unsub(); };
    },
  };
});
vi.mock('../src/renderer/remote-shim', () => ({ connectToHost: async () => {}, disconnectFromHost: async () => {} }));

import ConnectToDesktopButton from '../src/renderer/components/ConnectToDesktop';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('ConnectToDesktopButton connection-mode listener', () => {
  it('unsubscribes when unmounted', async () => {
    (window as any).claude = { android: { getPairedDevices: async () => ({ devices: [] }), tailscaleStatus: async () => ({ on: true }) } };
    const { unmount } = render(<ConnectToDesktopButton />);
    await waitFor(() => expect(subs.added).toBe(1));
    unmount();
    expect(subs.removed).toBe(1);
  });
});
