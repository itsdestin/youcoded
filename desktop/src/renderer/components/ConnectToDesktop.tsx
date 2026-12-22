// Settings → Connect to Desktop (the phone app only): pair with a computer, switch to it and back.
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useScreenOpen } from '../shoot-mode';
import { plainMessage } from '../utils/ipc-error';
import { Button, CARD_LEVEL_1, TextInput, Dialog, SettingRow, Callout, ErrorState, SectionLabel } from './ui';

interface PairedDevice {
  name: string;
  host: string;
  port: number;
  password: string;
}

export default function ConnectToDesktopButton() {
  const [open, setOpen] = useState(false);
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([]);
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [connectedDeviceName, setConnectedDeviceName] = useState('');
  const [connecting, setConnecting] = useState(false);
  // A connect or disconnect that failed, with what Try again runs.
  const [connectError, setConnectError] = useState<{ message: string; retry: () => void } | null>(null);
  // A saved computer that could not be saved or removed, with the action to try again.
  // WHY: while paired, Save and Remove really ask the phone's own runtime now, and that can
  // fail or time out; before, the failure went nowhere and the row just stayed.
  const [deviceError, setDeviceError] = useState<{ message: string; retry: () => void } | null>(null);
  const [showConnectForm, setShowConnectForm] = useState(false);
  const [formName, setFormName] = useState('Desktop');
  const [formHost, setFormHost] = useState('');
  const [formPort, setFormPort] = useState('9900');
  const [formPassword, setFormPassword] = useState('');
  // WHY three answers (Destin, 2026-11-10): the warning used to ask the backend, which cannot see the phone's Tailscale and
  // always said "not connected" — so it showed with Tailscale on and could not be allowed to block anything. The phone app
  // now answers itself: true, false, or null when it cannot tell (then no warning and nothing blocked).
  const [tailscaleOn, setTailscaleOn] = useState<boolean | null>(null);
  // "Try anyway": the check could be wrong on an unusual phone, and a wrong "off" must never lock anyone out.
  const [tailscaleOverride, setTailscaleOverride] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const claude = (window as any).claude;
  // photo-only build: only mounted inside AndroidSettings (`?platform=android`);
  // its default (not-connected, no form) view — a static Scan QR / Enter
  // Manually choice, no live pairing handshake needed to show it correctly.
  useScreenOpen('settings/android/connect-desktop', () => { setOpen(true); setShowConnectForm(false); });

  // Track connection mode
  useEffect(() => {
    // WHY: the unsubscribe used to be returned from the .then callback, which React ignores, so listeners leaked.
    // Keep it and call it on unmount (and skip subscribing if we unmounted before the import finished).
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

  // Load paired devices on mount
  useEffect(() => {
    claude.android?.getPairedDevices?.()
      .then((devices: any) => setPairedDevices(devices?.devices || devices || []))
      .catch(() => {});
  }, []);

  // Check Tailscale status when popup opens
  useEffect(() => {
    if (!open) return;
    setConnectError(null);
    setTailscaleOverride(false); setTailscaleOn(null); // WHY null first (final review): a reopen must not flash the last opening's answer
    let live = true;
    const check = () => {
      Promise.resolve(claude.android?.tailscaleStatus?.())
        .then((status: any) => { if (live) setTailscaleOn(typeof status?.on === 'boolean' ? status.on : null); })
        .catch(() => { if (live) setTailscaleOn(null); });
    };
    check();
    // Coming back from the Tailscale app (the warning's own button sends the person there) re-checks, so the warning
    // clears without closing and reopening this screen.
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { live = false; document.removeEventListener('visibilitychange', onVisible); };
  }, [open]);
  // Off, and not overridden. Never while a computer is connected: that connection is the proof Tailscale works.
  const tailscaleBlocks = tailscaleOn === false && !tailscaleOverride && !remoteConnected;

  const doConnect = useCallback(async (device: PairedDevice) => {
    setConnecting(true);
    setConnectError(null);
    try {
      const { connectToHost } = await import('../remote-shim');
      await connectToHost(device.host, device.port, device.password);
      setConnectedDeviceName(device.name);
      setOpen(false);
    } catch (err: any) {
      setConnectError({ message: plainMessage(err, "Couldn't connect to this computer."), retry: () => { void doConnect(device); } });
    } finally {
      setConnecting(false);
    }
  }, []);

  const handleSaveDevice = useCallback(async () => {
    if (!formHost.trim()) return;
    const device: PairedDevice = {
      name: formName.trim() || 'Desktop',
      host: formHost.trim(),
      port: parseInt(formPort) || 9900,
      password: formPassword,
    };
    setDeviceError(null);
    try {
      await claude.android?.savePairedDevice?.(device);
    } catch (err: any) {
      // The runtime's own words (it did not answer / could not be reached) — no guessed cause.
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
      // The row stays: the computer is still saved on the phone, so saying otherwise would be false.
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
      setConnectedDeviceName('');
    } catch (err: any) {
      setConnectError({ message: plainMessage(err, 'Disconnect failed'), retry: () => { void handleDisconnect(); } });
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

  const subtitle = remoteConnected
    ? `Connected · ${connectedDeviceName || 'Desktop'}`
    : pairedDevices.length > 0
      ? `${pairedDevices.length} saved device${pairedDevices.length !== 1 ? 's' : ''}`
      : 'Not configured';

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
        // WHY no coloured description: the icon already carries a green dot when connected.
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

              {/* Tailscale warning */}
              {tailscaleBlocks && (
                <Callout
                  tone="warning"
                  // WHY no warning triangle (final-review#ST-30, Destin: "remove the
                  // exclamation triangle thing in front of tailscale not connected"):
                  // the box's amber tint already says "warning", and it was the only
                  // notice in the app with a glyph of its own.
                  title="Turn on Tailscale to connect"
                  // WHY buttons, and the sections below hidden (Destin, 2026-11-10: "it still lets me click desktop to
                  // connect, despite the fact that it obviously won't work … probably too subtle given its significance").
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

              {/* Connected banner */}
              {remoteConnected && (
                <div className="bg-green-400/10 border border-green-400/25 rounded-lg p-3">
                  <div className="flex items-center gap-2 mb-2">
                    <span className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
                    {/* WHY plain text (guide: success lines lose their
                        colour — only the dot stays green): was a hand-rolled
                        text-green-400 sentence. */}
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
                    {connecting ? 'Disconnecting...' : 'Disconnect — Return to Local'}
                  </Button>
                </div>
              )}

              {connectError && (
                <ErrorState mode="recoverable" message={connectError.message} onRetry={connectError.retry} variant="inline" />
              )}

              {deviceError && (
                <ErrorState mode="recoverable" message={deviceError.message} onRetry={deviceError.retry} variant="inline" />
              )}

              {/* Saved devices and Add device hide while Tailscale is off (Destin, 2026-11-10: "kinda just clutter"); Try anyway brings them back. */}
              {!tailscaleBlocks && pairedDevices.length > 0 && (
                <section>
                  {/* WHY SectionLabel, sentence case (labels batch, guide: no
                      spaced capitals — decisions H-3/L-1…L-4). */}
                  <SectionLabel className="mb-2">Saved devices</SectionLabel>
                  <div className="space-y-2">
                    {pairedDevices.map(device => (
                      // K6. The row was already two controls in a flex box: a
                      // borderless <button> wrapping the name so the whole thing
                      // connects, plus a bare ✕. SettingRow expresses exactly
                      // that — onClick makes the row the hit target and stops the
                      // control's click from bubbling into it, so Remove no
                      // longer risks also firing Connect.
                      <SettingRow
                        key={`${device.host}:${device.port}`}
                        variant="item"
                        title={device.name}
                        description={`${device.host}:${device.port}`}
                        descriptionClassName="text-fg-muted font-mono"
                        onClick={() => doConnect(device)}
                        disabled={connecting || remoteConnected}
                        control={
                          <Button variant="ghost" size="sm" onClick={() => handleRemoveDevice(device)}>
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

              {/* Add new device */}
              {!tailscaleBlocks && !remoteConnected && !connecting && (
                <section>
                  {/* WHY "Add device": sentence case like every other label (Destin, 2026-09-29), and the same words in its aria-label, titles and hints. */}
                  {pairedDevices.length > 0 && (
                    <SectionLabel className="mb-2">Add device</SectionLabel>
                  )}
                  {/* WHY the add-device buttons and their how-to line share one card (final-review
                      #ST-21/#PR-7, the one popup rule): the buttons sat bare on the popup and the
                      line floated loose at its foot (guide: text that describes a card lives in it).
                      The line now shows only while there is something to add. */}
                  {!showConnectForm ? (
                    <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
                      <p className="text-2xs text-fg-muted">
                        Connect to the YouCoded desktop app on your computer. Set up remote access in the desktop app's settings first.
                      </p>
                      {/* Both only had an active: state, so on desktop nothing
                          happened on hover at all. */}
                      <Button onClick={handleScanQr} className="w-full">
                        Scan QR code
                      </Button>
                      <Button variant="secondary" onClick={() => setShowConnectForm(true)} className="w-full">
                        Enter manually
                      </Button>
                    </div>
                  ) : (
                    // The shared first-level card (it was the same look hand-typed, outline missing).
                    <div className={`${CARD_LEVEL_1} space-y-3 p-3`}>
                      {/* All four fields were the same bg-well / rounded-sm /
                          focus:border-fg-muted recipe; they're the shared FIELD surface
                          now (change 20). The Cancel + Save row below stays outside as a
                          form footer — it sits under the whole form, not beside one
                          field, so it is NOT an InputGroup. */}
                      <div>
                        {/* WHY: field captions drop the spaced-caps eyebrow +
                            sentence case (labels batch). */}
                        <label className="text-xs font-medium text-fg-muted block mb-1">Device name</label>
                        <TextInput
                          size="sm"
                          value={formName}
                          onChange={e => setFormName(e.target.value)}
                          placeholder="My desktop"
                          // WHY: matches the visible label's new sentence
                          // case (labels batch) — this field has no other
                          // established Title-Case reference elsewhere.
                          aria-label="Device name"
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label className="text-xs font-medium text-fg-muted block mb-1">Host / IP</label>
                        <TextInput
                          size="sm"
                          value={formHost}
                          onChange={e => setFormHost(e.target.value)}
                          placeholder="100.x.x.x"
                          aria-label="Host / IP"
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
                        <TextInput
                          size="sm"
                          type="password"
                          value={formPassword}
                          onChange={e => setFormPassword(e.target.value)}
                          placeholder="Remote access password"
                          aria-label="Remote access password"
                          className="w-full"
                        />
                      </div>
                      <div className="flex gap-2">
                        {/* Collapses the add-device form rather than closing the
                            panel, so it isn't a redundant text cancel. */}
                        <Button variant="secondary" onClick={() => setShowConnectForm(false)}>
                          Cancel
                        </Button>
                        <Button onClick={handleSaveDevice} disabled={!formHost.trim()} className="flex-1">
                          Save &amp; Connect
                        </Button>
                      </div>
                    </div>
                  )}
                </section>
              )}

      </Dialog>
    </>
  );
}
