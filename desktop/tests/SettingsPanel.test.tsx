// @vitest-environment jsdom
// Settings → Remote access: the panel's controls, the setup banner and the end-of-setup check; and the phone's Disconnect.
import { afterEach, expect, it, vi, describe } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import RemoteAccessSettings from '../src/renderer/components/RemoteAccessSettings';
import { renderPrerequisite, renderSetupProgress, type SetupCheck, type TailscaleInfo } from '../src/renderer/components/remote-access-setup';
import { remoteIndicator } from '../src/renderer/components/remote/remote-indicator';

describe('SettingsPanel — remote access panel', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });
  const address = 'https://home-laptop.example-tailnet.ts.net';
  const phone = { id: 'phone', name: 'My phone', online: true, createdAt: 0, lastSeenAt: 0 };
  const tablet = { id: 'tablet', name: 'My tablet', online: false, createdAt: 0, lastSeenAt: 0 };
  async function mount(devices: Array<Record<string, unknown>> = [phone, tablet]) {
    const fns = { onSetPassword: vi.fn(async () => true), onSetKeepAwake: vi.fn(async (_: unknown) => ({})), onUnpairDevice: vi.fn(async (_: string) => true) };
    (window as any).claude = {
      remote: {
        getConfig: async () => ({ enabled: true, port: 9900, hasPassword: true, keepAwakeHours: 4, clientCount: devices.length }),
        detectTailscale: async () => ({ installed: true, connected: true, state: 'running', ip: '100.64.0.70', hostname: 'home-laptop', url: address }),
        getStatus: async () => ({ state: 'listening', port: 9900 }),
        devices: { list: async () => devices, unpair: fns.onUnpairDevice },
        setPassword: fns.onSetPassword,
        setConfig: fns.onSetKeepAwake,
      },
    };
    render(<RemoteAccessSettings open onReportIssue={() => {}} />);
    // The reads wait for the panel's slide-in.
    await screen.findByText(/^Connected ·/, undefined, { timeout: 2000 });
    fireEvent.click(screen.getByRole('button', { name: /Remote access/ }));
    return fns;
  }

  it('password field states the length hint and the disconnect warning, with no Generate button', async () => {
    await mount();
    // No Generate button.
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
    // The guidance and the consequence are both stated.
    expect(screen.getByText('At least 8 characters.')).toBeTruthy();
    expect(screen.getByText(/disconnects every device/)).toBeTruthy();
  });

  it('preserves the panel: enabled, password, keep awake, Add device and Info', async () => {
    const fns = await mount();
    expect(screen.getByRole('switch', { name: 'Remote access on' })).toBeTruthy();
    const password = screen.getByLabelText('Remote access password');
    fireEvent.change(password, { target: { value: 'preview-secret' } });
    fireEvent.change(screen.getByLabelText('Confirm remote access password'), { target: { value: 'preview-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    expect(fns.onSetPassword).toHaveBeenCalled();
    for (const name of ['Off', '1h', '4h', '8h', '24h']) expect(screen.getByRole('tab', { name })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '8h' }));
    expect(fns.onSetKeepAwake).toHaveBeenCalledWith({ keepAwakeHours: 8 });
    const add = screen.getByRole('button', { name: 'Add device' });
    fireEvent.click(add);
    // The address appears in the Tailscale section AND in the Add device panel, and the two
    // must be the same string. A tester was shown a bare IP in one place and a tailnet
    // hostname in the other, with nothing saying they were the same machine.
    const shown = screen.getAllByText(address);
    expect(shown.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps offline devices, marks them, and confirms unpairing before acting', async () => {
    const fns = await mount();
    expect(screen.getByText('Offline')).toBeTruthy();
    // Only the online device and the panel's ready dot (and the Tailscale status dot) may be green, never a
    // remembered offline device.
    // styling-hook: the green dot is the only handle jsdom gives on 'this is shown as live'.
    expect(document.querySelectorAll('.bg-green-400').length).toBe(3);
    fireEvent.click(screen.getByRole('button', { name: 'Unpair My tablet' }));
    expect(fns.onUnpairDevice).not.toHaveBeenCalled();
    expect(screen.getByText(/pair again/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm unpair' }));
    expect(fns.onUnpairDevice).toHaveBeenCalledWith('tablet');
    expect(screen.queryByText('Skip password on Tailscale')).toBeNull();
  });

  it('says when an unpair did not happen, instead of the device quietly staying', async () => {
    const fns = await mount();
    fns.onUnpairDevice.mockRejectedValueOnce(new Error('the computer did not answer'));
    fireEvent.click(screen.getByRole('button', { name: 'Unpair My tablet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm unpair' }));
    expect(await screen.findByText("Couldn't unpair that device.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(screen.queryByText('My tablet')).toBeNull());
    expect(screen.queryByText("Couldn't unpair that device.")).toBeNull();
  });

  it('a slow failed unpair still says so after another device unpaired fine', async () => {
    const fns = await mount();
    let fail!: (e: Error) => void;
    fns.onUnpairDevice.mockImplementationOnce(() => new Promise<boolean>((_ok, reject) => { fail = reject; }));
    const unpair = (name: string) => {
      fireEvent.click(screen.getByRole('button', { name: `Unpair ${name}` }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm unpair' }));
    };
    unpair('My phone');
    unpair('My tablet');
    await vi.waitFor(() => expect(screen.queryByText('My tablet')).toBeNull());
    fail(new Error('the computer did not answer'));
    expect(await screen.findByText("Couldn't unpair that device.")).toBeTruthy();
    expect(screen.getByText('My phone')).toBeTruthy();
  });

  it('keeps a phone signed out after 90 unused days as a muted row that Remove clears with no confirm', async () => {
    const fns = await mount([phone, { ...tablet, id: 'old', name: 'Old phone', lastSeenAt: Date.UTC(2026, 6, 20), expired: true }]);
    expect(screen.getByText(/90 days/)).toBeTruthy();
    // Not described as Offline / Last used: it is signed out, not merely away.
    expect(screen.queryByText(/Offline · Last used/)).toBeNull();
    expect(screen.getByText('Old phone').closest('.opacity-60')).not.toBeNull();
    // Unpair's "pair again" confirm does not apply: the phone is already signed out.
    expect(screen.queryByRole('button', { name: 'Unpair Old phone' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Old phone' }));
    expect(fns.onUnpairDevice).toHaveBeenCalledWith('old');
  });

  // The bug report opens above this popup, outside its panel: a press there must not close it.
  it('closes from its scrim, not from a press elsewhere on the page', async () => {
    await mount();
    fireEvent.mouseDown(document.body);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(document.querySelector('.layer-scrim')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('SettingsPanel — the remote-access light', () => {
  // The defect this guards: the light went green because the switch was on, so a server whose
  // port never bound still said Connected. It must follow what the server reports.
  const ts = { installed: true, connected: true };
  const port = 9900;

  it('is green only when the server is actually listening', () => {
    expect(remoteIndicator(false, { state: 'listening', port }, true, ts)).toEqual({ connected: true, kind: 'connected' });
  });

  it('stays off when the switch is on but the server failed to start', () => {
    expect(remoteIndicator(false, { state: 'failed', reason: 'listen EADDRINUSE', port }, true, ts)).toEqual({ connected: false, kind: 'failed' });
  });

  it('stays off when the switch is on but the server stopped, or has not answered yet', () => {
    expect(remoteIndicator(false, { state: 'stopped', port }, true, ts).connected).toBe(false);
    expect(remoteIndicator(false, null, true, ts).connected).toBe(false);
  });

  it('is not green without a signed-in Tailscale, even when listening', () => {
    expect(remoteIndicator(false, { state: 'listening', port }, true, { installed: true, connected: false })).toEqual({ connected: false, kind: 'tailscale-signed-out' });
    expect(remoteIndicator(false, { state: 'listening', port }, true, { installed: false })).toEqual({ connected: false, kind: 'no-tailscale' });
  });
});

describe('SettingsPanel — remote setup flow', () => {
  afterEach(cleanup);

  const noop = () => {};
  const ts = (over: Partial<TailscaleInfo> = {}): TailscaleInfo =>
    ({ installed: true, connected: true, state: 'running', ip: '100.64.0.70', hostname: 'home-laptop', url: 'http://100.64.0.70:9900', ...over });

  /** The panel opens saying what is missing, with one button forward; setup's final check is real. */
  describe('the setup banner says which prerequisite is missing', () => {
    it('offers Set up when Tailscale is not installed', () => {
      const run = vi.fn();
      render(<>{renderPrerequisite({ ...ts(), installed: false, state: 'not-installed' }, false, run, noop)}</>);
      expect(screen.getByText('Not set up yet.')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
      expect(run).toHaveBeenCalled();
    });

    it('offers Sign in when it is installed but signed out', () => {
      const connect = vi.fn();
      render(<>{renderPrerequisite(ts({ connected: false, state: 'signed-out', url: null }), false, noop, connect)}</>);
      expect(screen.getByText(/not signed in yet/)).toBeTruthy();
      // WHY this button must NOT be the install button: pressing Set up opens the "this will
      // download 50MB" confirmation for software that is already on the machine.
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      expect(connect).toHaveBeenCalled();
    });

    it('offers Turn on when it is installed but switched off', () => {
      const connect = vi.fn();
      render(<>{renderPrerequisite(ts({ connected: false, state: 'stopped', url: null }), false, noop, connect)}</>);
      expect(screen.getByText(/switched off/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
      expect(connect).toHaveBeenCalled();
    });

    it('does not name a cause when Tailscale did not give one', () => {
      // The old copy asserted the VPN was off and sent the user to the Tailscale app. That
      // is a guess: not-connected has several causes and this branch is the one where we
      // could not tell them apart.
      render(<>{renderPrerequisite(ts({ connected: false, state: 'unknown', url: null }), false, noop, noop)}</>);
      expect(screen.getByText(/isn.t connected/)).toBeTruthy();
      expect(screen.queryByText(/VPN isn.t active/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy();
    });

    it('points at the password field once the transport is ready', () => {
      render(<>{renderPrerequisite(ts(), false, noop, noop)}</>);
      expect(screen.getByText(/Set a password below/)).toBeTruthy();
    });

    it('does not send a fully configured computer back to the installer', () => {
      // Connected with a password but no address must not read "Not set up yet." with an installer button.
      const connect = vi.fn();
      render(<>{renderPrerequisite(ts({ url: null, ip: null }), true, noop, connect)}</>);
      expect(screen.queryByText('Not set up yet.')).toBeNull();
      expect(screen.getByText(/an address yet/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(connect).toHaveBeenCalled();
    });
  });

  describe('the end of setup is a check, not a claim', () => {
    const checked = (over: Partial<SetupCheck>) =>
      render(<>{renderSetupProgress('checked', '', { listening: false, address: null, reason: null, ...over }, noop, noop, noop, noop)}</>);

    it('reports the listener and says no device has been tried', () => {
      checked({ listening: true, address: 'http://100.64.0.70:9900' });
      expect(screen.getByText(/100\.64\.0\.70:9900/)).toBeTruthy();
      // Contract row R1: a device is not pretended to be tested. Nothing in this flow has
      // contacted the phone, so nothing here may imply the phone works.
      expect(screen.getByText(/No device/)).toBeTruthy();
    });

    it('repeats the reason the server gave, with a retry', () => {
      checked({ listening: false, reason: 'listen EADDRINUSE: address already in use 100.64.0.70:9900' });
      expect(screen.getByText(/EADDRINUSE/)).toBeTruthy();
    });

    it('invents nothing when the server gave no reason', () => {
      checked({ listening: false, reason: null });
      expect(screen.getByText(/isn.t ready yet/)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Report/i })).toBeTruthy();
    });

    it('shows the check running rather than jumping to a result', () => {
      render(<>{renderSetupProgress('checking', '', null, noop, noop, noop, noop)}</>);
      expect(screen.getByText(/Checking this computer/)).toBeTruthy();
    });
  });

  // Where the `state` above comes from — signed-out vs switched off vs unknown — is pinned
  // by behaviour in `remote-config.test.ts` → detectTailscale, against real BackendState
  // values, rather than by scanning the mapping table here.
});

// Removing a saved computer asks the phone's runtime, which can fail or time out; that must show.
describe('SettingsPanel — the Android app\'s saved computers', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('a Remove that fails says so with the runtime\'s own words, keeps the row, and Retry works', async () => {
    const { default: ConnectToDesktopButton } = await import('../src/renderer/components/ConnectToDesktop');
    const removePairedDevice = vi.fn()
      .mockRejectedValueOnce(new Error('The phone did not answer.'))
      .mockResolvedValue(true);
    (window as any).claude = {
      android: {
        getPairedDevices: vi.fn(async () => ({ devices: [{ name: 'Desk', host: 'desk', port: 9900, password: 'pw' }] })),
        removePairedDevice,
      },
      remote: { detectTailscale: vi.fn(async () => null) },
    };
    render(<ConnectToDesktopButton />);
    fireEvent.click(await screen.findByText('1 saved device'));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove computer' }));
    expect(await screen.findByText("Couldn't remove Desk: The phone did not answer.")).toBeTruthy();
    expect(screen.getByText('Desk')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(screen.queryByText('Desk')).toBeNull());
    expect(removePairedDevice).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Couldn't remove/)).toBeNull();
  });
});

describe('SettingsPanel — leaving the computer this phone is connected to', () => {
  afterEach(async () => { cleanup(); delete (window as any).claude; vi.doUnmock('../src/renderer/remote-shim'); (await import('../src/renderer/platform')).setConnectionMode('local'); });

  it('a Disconnect that fails says why, and Try again asks again', async () => {
    const disconnectFromHost = vi.fn().mockRejectedValueOnce(new Error('The computer did not answer.')).mockResolvedValue(undefined);
    vi.doMock('../src/renderer/remote-shim', () => ({ connectToHost: vi.fn(), disconnectFromHost }));
    (await import('../src/renderer/platform')).setConnectionMode('remote');
    const { default: ConnectToDesktopButton } = await import('../src/renderer/components/ConnectToDesktop');
    (window as any).claude = { android: { getPairedDevices: async () => ({ devices: [] }), tailscaleStatus: async () => ({ on: true }) } };
    render(<ConnectToDesktopButton />);
    fireEvent.click(await screen.findByText('Connect to Desktop'));
    fireEvent.click(await screen.findByRole('button', { name: /Disconnect/ }));
    expect(await screen.findByText('The computer did not answer.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(disconnectFromHost).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('The computer did not answer.')).toBeNull();
  });
});
