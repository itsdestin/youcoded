// Settings → Connect to Desktop (the phone app only): pair with a computer, switch to it and back.
import { useState, useEffect, useCallback, useRef } from 'react';
import { useScreenOpen } from '../shoot-mode';
import { plainMessage } from '../utils/ipc-error';
import { lastComputer } from '../last-computer';
import { signInFailureText } from '../saved-computer-notices';
import { PHONE_COMPUTER_TOO_OLD, PHONE_COMPUTER_UNREACHABLE } from '../computer-answers';
import type { SignInFailure } from '../remote-shim';
import { Button, CARD_LEVEL_1, TextInput, Dialog, SettingRow, Callout, ErrorState, FieldError, SectionLabel } from './ui';
import { PasswordBox } from './remote/PasswordReveal';

interface PairedDevice {
  name: string;
  host: string;
  port: number;
  password: string;
}

/** The computer shows and copies `http://ip:port`, so the host box takes that whole text. A bare IPv6 address (several
 *  colons, no brackets) is left alone. */
function splitAddress(text: string): { host: string; port?: string } {
  const bare = text.trim().replace(/^(https?|wss?):\/\//i, '').replace(/\/.*$/, '');
  const m = /^(\[[^\]]*\]|[^:]*):(\d+)$/.exec(bare);
  return m ? { host: m[1], port: m[2] } : { host: bare };
}

export default function ConnectToDesktopButton() {
  const [open, setOpen] = useState(false);
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([]);
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<{ message: string; retry: () => void } | null>(null);
  const [deviceError, setDeviceError] = useState<{ message: string; retry: () => void } | null>(null);
  const [showConnectForm, setShowConnectForm] = useState(false);
  const [formName, setFormName] = useState('Desktop');
  const [formHost, setFormHost] = useState('');
  const [formPort, setFormPort] = useState('9900');
  const [formPassword, setFormPassword] = useState('');
  // Why the computer turned the password down; shown under the box, which takes the focus.
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (passwordError) passwordRef.current?.focus(); }, [passwordError]);
  const [removing, setRemoving] = useState<PairedDevice | null>(null);
  // null = the phone cannot tell: no warning, nothing blocked.
  const [tailscaleOn, setTailscaleOn] = useState<boolean | null>(null);
  // The check can be wrong, and a wrong "off" must never lock anyone out.
  const [tailscaleOverride, setTailscaleOverride] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const claude = (window as any).claude;
  useScreenOpen('settings/android/connect-desktop', () => { setOpen(true); setShowConnectForm(false); });

  useEffect(() => {
    let live = true;
    let unsub: (() => void) | undefined;
    import('../platform').then(({ isRemoteMode, onConnectionModeChange }) => {
      if (!live) return;
      setRemoteConnected(isRemoteMode());
      unsub = onConnectionModeChange((mode) => {
        setRemoteConnected(mode === 'remote');
      });
    });
    return () => { live = false; unsub?.(); };
  }, []);

  useEffect(() => {
    claude.android?.getPairedDevices?.()
      .then((devices: any) => setPairedDevices(devices?.devices || devices || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!open) return;
    setConnectError(null);
    setPasswordError(null);
    setTailscaleOverride(false); setTailscaleOn(null); // a reopen must not flash the last answer
    let live = true;
    const check = () => {
      Promise.resolve(claude.android?.tailscaleStatus?.())
        .then((status: any) => { if (live) setTailscaleOn(typeof status?.on === 'boolean' ? status.on : null); })
        .catch(() => { if (live) setTailscaleOn(null); });
    };
    check();
    // Re-check when the person returns from the Tailscale app.
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { live = false; document.removeEventListener('visibilitychange', onVisible); };
  }, [open]);
  // Never block while connected: the connection proves Tailscale works.
  const tailscaleBlocks = tailscaleOn === false && !tailscaleOverride && !remoteConnected;

  const doConnect = useCallback(async (device: PairedDevice) => {
    setConnecting(true);
    setConnectError(null);
    setPasswordError(null);
    try {
      const { connectToHost } = await import('../remote-shim');
      await connectToHost(device.host, device.port, device.password);
      setOpen(false);
    } catch (err: any) {
      const failure: SignInFailure | undefined = err?.signInFailure;
      if (failure?.kind === 'refused' && failure.reason === 'invalid-credentials') {
        // Trying the same password again cannot work: open this computer for editing. Saving replaces its row.
        setFormName(device.name);
        setFormHost(device.host);
        setFormPort(String(device.port));
        setFormPassword('');
        setShowConnectForm(true);
        setPasswordError(signInFailureText(failure));
        return;
      }
      const message = !failure ? plainMessage(err, "Couldn't connect to this computer.")
        : failure.kind !== 'unreachable' ? signInFailureText(failure)
          : err.message === PHONE_COMPUTER_TOO_OLD ? PHONE_COMPUTER_TOO_OLD : PHONE_COMPUTER_UNREACHABLE;
      setConnectError({ message, retry: () => { void doConnect(device); } });
    } finally {
      setConnecting(false);
    }
  }, []);

  const handleSaveDevice = useCallback(async () => {
    const address = splitAddress(formHost);
    if (!address.host || !formPassword) return;
    const device: PairedDevice = {
      name: formName.trim() || 'Desktop',
      host: address.host,
      port: parseInt(address.port ?? formPort) || 9900,
      password: formPassword,
    };
    setDeviceError(null);
    try {
      await claude.android?.savePairedDevice?.(device);
    } catch (err: any) {
      // No guessed cause.
      setDeviceError({ message: `Couldn't save ${device.name}: ${err?.message || 'the phone gave no reason.'}`, retry: () => { void handleSaveDevice(); } });
      return;
    }
    setPairedDevices(prev => [...prev.filter(d => d.host !== device.host || d.port !== device.port), device]);
    setShowConnectForm(false);
    setFormName('Desktop');
    setFormHost('');
    setFormPort('9900');
    setFormPassword('');
    await doConnect(device);
  }, [formName, formHost, formPort, formPassword, doConnect]);

  const handleRemoveDevice = useCallback(async (device: PairedDevice): Promise<void> => {
    setDeviceError(null);
    try {
      await claude.android?.removePairedDevice?.(device.host, device.port);
    } catch (err: any) {
      // The row stays: the computer is still saved.
      setDeviceError({ message: `Couldn't remove ${device.name}: ${err?.message || 'the phone gave no reason.'}`, retry: () => { void handleRemoveDevice(device); } });
      return;
    }
    setPairedDevices(prev => prev.filter(d => d.host !== device.host || d.port !== device.port));
  }, []);

  const handleDisconnect = useCallback(async () => {
    setConnecting(true);
    setConnectError(null);
    try {
      const { disconnectFromHost } = await import('../remote-shim');
      await disconnectFromHost();
    } catch (err: any) {
      setConnectError({ message: plainMessage(err, 'Couldn’t disconnect.'), retry: () => { void handleDisconnect(); } });
    } finally {
      setConnecting(false);
    }
  }, []);

  const handleScanQr = useCallback(async () => {
    const result = await claude.android?.scanQr?.();
    if (result?.url) {
      try {
        const u = new URL(result.url);
        setFormHost(u.hostname);
        setFormPort(u.port || '9900');
        setShowConnectForm(true);
      } catch { /* invalid URL */ }
    }
  }, []);

  // Read from the saved computers, so the name survives a reconnect or a restart of the app.
  const last = remoteConnected ? lastComputer() : null;
  const connectedDeviceName = pairedDevices.find(d => d.host === last?.host && d.port === last?.port)?.name ?? '';

  const subtitle = remoteConnected
    ? `Connected · ${connectedDeviceName || 'Desktop'}`
    : pairedDevices.length > 0
      ? `${pairedDevices.length} saved device${pairedDevices.length !== 1 ? 's' : ''}`
      : 'Not set up';

  return (
    <>
      <SettingRow
        icon={
          <div className="relative flex items-center justify-center">
            <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <line x1="8" y1="21" x2="16" y2="21" />
              <line x1="12" y1="17" x2="12" y2="21" />
            </svg>
            {remoteConnected && (
              <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-green-400 ring-1 ring-panel" />
            )}
          </div>
        }
        title="Connect to Desktop"
        description={subtitle}
        onClick={() => { setOpen(true); setShowConnectForm(false); }}
      />

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Connect to Desktop"
        size="panel"
        panelRef={popupRef}
        screen="settings/android/connect-desktop"
      >

              {tailscaleBlocks && (
                <Callout
                  tone="warning"
                  title="Turn on Tailscale to connect"
                  actionsPlacement="below"
                  actions={
                    <>
                      <Button variant="ghost" size="sm" onClick={() => setTailscaleOverride(true)}>Try anyway</Button>
                      <Button size="sm" onClick={() => { void claude.android?.openTailscale?.(); }}>Open Tailscale</Button>
                    </>
                  }
                >
                  Tailscale is off on this phone. YouCoded reaches your computer only through Tailscale, on both devices.
                </Callout>
              )}

              {remoteConnected && (
                <div className="bg-green-400/10 border border-green-400/25 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
                    <span className="text-xs text-fg-2 font-medium">
                      Connected to {connectedDeviceName || 'Desktop'}
                    </span>
                  </div>
                  <Button
                    variant="secondary"
                    onClick={handleDisconnect}
                    disabled={connecting}
                    className="w-full"
                  >
                    {connecting ? 'Disconnecting...' : 'Disconnect — use this phone only'}
                  </Button>
                </div>
              )}

              {connectError && (
                <ErrorState mode="recoverable" message={connectError.message} onRetry={connectError.retry} variant="inline" />
              )}

              {deviceError && (
                <ErrorState mode="recoverable" message={deviceError.message} onRetry={deviceError.retry} variant="inline" />
              )}

              {!tailscaleBlocks && pairedDevices.length > 0 && (
                <section>
                  <SectionLabel className="mb-2">Saved devices</SectionLabel>
                  <div className="space-y-2">
                    {pairedDevices.map(device => (
                      <SettingRow
                        key={`${device.host}:${device.port}`}
                        variant="item"
                        title={device.name}
                        description={`${device.host}:${device.port}`}
                        descriptionClassName="text-fg-muted font-mono"
                        onClick={() => doConnect(device)}
                        disabled={connecting || remoteConnected}
                        control={
                          <Button variant="ghost" size="sm" onClick={() => setRemoving(device)}>
                            Remove
                          </Button>
                        }
                      />
                    ))}
                  </div>
                </section>
              )}

              {connecting && !remoteConnected && (
                <div className="text-center py-2">
                  <span className="text-xs text-fg-dim">Connecting...</span>
                </div>
              )}

              {!tailscaleBlocks && !remoteConnected && !connecting && (
                <section>
                  {pairedDevices.length > 0 && (
                    <SectionLabel className="mb-2">Add device</SectionLabel>
                  )}
                  {!showConnectForm ? (
                    <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
                      <p className="text-2xs text-fg-muted">
                        Connect to the YouCoded desktop app on your computer. Set up remote access in the desktop app's settings first.
                      </p>
                      <Button onClick={handleScanQr} className="w-full">
                        Scan QR code
                      </Button>
                      <Button variant="secondary" onClick={() => setShowConnectForm(true)} className="w-full">
                        Enter manually
                      </Button>
                    </div>
                  ) : (
                    <div className={`${CARD_LEVEL_1} space-y-3 p-3`}>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Device name</label>
                        <TextInput
                          size="sm"
                          value={formName}
                          onChange={e => setFormName(e.target.value)}
                          placeholder="My desktop"
                          aria-label="Device name"
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Computer’s address</label>
                        <TextInput
                          size="sm"
                          value={formHost}
                          onChange={e => setFormHost(e.target.value)}
                          onBlur={() => {
                            const address = splitAddress(formHost);
                            setFormHost(address.host);
                            if (address.port) setFormPort(address.port);
                          }}
                          placeholder="100.x.x.x"
                          aria-label="Computer’s address"
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Port</label>
                        <TextInput
                          size="sm"
                          value={formPort}
                          onChange={e => setFormPort(e.target.value)}
                          placeholder="9900"
                          aria-label="Port"
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Password</label>
                        <PasswordBox
                          ref={passwordRef}
                          value={formPassword}
                          onChange={e => setFormPassword(e.target.value)}
                          placeholder="Remote access password"
                          aria-label="Remote access password"
                        />
                        {passwordError && <FieldError as="p" size="2xs">{passwordError}</FieldError>}
                      </div>
                      <div className="flex gap-2">
                        <Button variant="secondary" onClick={() => { setShowConnectForm(false); setPasswordError(null); }}>
                          Cancel
                        </Button>
                        <Button onClick={handleSaveDevice} disabled={!formHost.trim() || !formPassword} className="flex-1">
                          Save &amp; Connect
                        </Button>
                      </div>
                    </div>
                  )}
                </section>
              )}

      </Dialog>

      {removing && (
        <Dialog
          open
          onClose={() => setRemoving(null)}
          layer={3}
          destructive
          size="prompt"
          title="Remove computer"
          noScreen="opens only from a saved computer's Remove button in the phone app"
        >
          <p className="text-xs text-fg-2 leading-relaxed">
            Remove “{removing.name}”? This phone forgets its address and password.
          </p>
          <div className="flex flex-col gap-2">
            <Button variant="danger" size="md" className="w-full" onClick={() => { const d = removing; setRemoving(null); void handleRemoveDevice(d); }}>
              Remove computer
            </Button>
            <Button variant="secondary" size="md" className="w-full" onClick={() => setRemoving(null)}>Cancel</Button>
          </div>
        </Dialog>
      )}
    </>
  );
}
