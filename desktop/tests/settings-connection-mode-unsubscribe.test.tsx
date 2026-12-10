// @vitest-environment jsdom
// Connect-to-Desktop card used to leave its connection-mode listener behind on unmount (the unsubscribe was
// returned from a .then callback, which React ignores). Every open/close grew the module-level list.
import React from 'react';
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

import { ConnectToDesktopButton } from '../src/renderer/components/SettingsPanel';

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
