// @vitest-environment jsdom
// Sync stopped on a refused GitHub sign-in: "Connect GitHub…" must start a new sign-in, although the dead one is stored.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import SyncSection from '../src/renderer/components/SyncPanel';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('Connect GitHub from the sync panel', () => {
  it('asks GitHub for a new code when the stored sign-in expired', async () => {
    const connectStart = vi.fn(async () => ({ userCode: 'AB12-CD34', verificationUri: 'https://github.com/login/device', expiresAt: 0 }));
    (window as any).claude = {
      sync: {
        getStatus: async () => ({ backends: [], lastSyncEpoch: null, backupMeta: null, warnings: [], syncInProgress: false, syncingBackendId: null, syncedCategories: [], lastSyncByDevice: {} }),
        getLog: async () => [],
      },
      syncSpaces: {
        status: async () => ({ enabled: true, spaces: [], recentEvents: [{ type: 'error', spaceId: 'personal', errorCode: 'github-auth', message: 'GitHub sign-in expired' }] }),
        onEvent: () => () => {},
        listDevices: async () => [],
      },
      github: { status: async () => ({ installed: true, authed: true }), connectStart, connectCancel: () => {}, onConnectDone: () => () => {} },
      session: { browse: async () => [] },
      on: { statusData: () => () => {} },
      off: () => {},
      shell: { openExternal: async () => {} },
    };
    render(<SyncSection autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect GitHub\u2026' }));
    expect(await screen.findByText('AB12-CD34')).toBeTruthy();
    expect(connectStart).toHaveBeenCalledTimes(1);
  });
});
