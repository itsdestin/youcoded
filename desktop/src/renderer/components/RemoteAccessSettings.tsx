// Settings → Remote access: the row and its popup.
import { useState, useEffect, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { lastUsedText } from './remote/last-used';
import { DEVICE_EXPIRY_DAYS } from '../../shared/remote-close-codes';
import SettingsExplainer, { InfoIconButton, type ExplainerSection } from './SettingsExplainer';
import type { ReportContext } from './development/BugReportPopup';
import { useScreenOpen } from '../shoot-mode';
import { Button, CARD_LEVEL_1, CloseButton, LoadingState, SegmentedTabs, Dialog, SettingRow, RowStatus, Callout, FieldError, SectionLabel, FieldRow, Tooltip, ErrorState } from './ui';
import { Toggle } from './settings-toggle';
import { RemotePasswordFields } from './remote/RemotePasswordFields';
import { renderPrerequisite, renderSetupProgress, plainReason } from './remote-access-setup';
import { remoteIndicator } from './remote/remote-indicator';
import { useRemoteAccess, MIN_REMOTE_PASSWORD_LENGTH } from './use-remote-access';

const TAILSCALE_DOWNLOAD = 'https://tailscale.com/download';

// Explainer behind the popup's (i) button. `canInstall` false: the app has no installer on this computer.
const remoteAccessExplainer = (canInstall: boolean): { intro: string; sections: ExplainerSection[] } => ({
  intro:
    "Remote access lets you use YouCoded from any phone, tablet, or other computer — even when you're across the world. Your main computer keeps doing all the actual work; the other device just shows you what's happening and lets you type.",
  sections: [
    {
      heading: 'What is Tailscale?',
      paragraphs: [
        "Tailscale is a free app that makes a private, secure link between your devices, like they're on the same WiFi, even when they're far apart. We use it because it's much safer than opening your computer to the open internet.",
        `${canInstall ? 'You install it once on your main computer (that\'s what the "Set up" button does)' : 'You install it once on your main computer, from Tailscale\'s website'}, then sign in with Google or GitHub. After that, you can scan a QR code on your phone to connect.`,
      ],
    },
    {
      heading: 'What the settings do',
      bullets: [
        { term: 'Enabled', text: 'Turns remote access on or off. When off, no other device can connect to this computer.' },
        { term: 'Password', text: "A short word or phrase you'll type on your phone or tablet to prove it's really you. Required by default." },
        { term: 'Keep awake', text: "Stops your computer from going to sleep so it stays ready to respond. Set to a few hours during a session, or 'Off' to let it sleep normally." },
      ],
    },
    {
      heading: 'Common issues',
      bullets: [
        { term: '"Tailscale not installed"', text: canInstall ? 'Click "Set up" and follow the prompts. It downloads about 50MB and asks you to sign in through a browser.' : "Install it from Tailscale's website, then press Check again. It asks you to sign in through a browser." },
        { term: '"Switched off" or "Not signed in"', text: 'Tailscale is installed but not running. The Remote access panel has a button that fixes whichever one it is.' },
        { term: "Phone can't connect", text: 'Make sure Tailscale is also installed on your phone and signed in to the same account. Both devices need it running at the same time.' },
        { term: "QR code won't scan", text: 'Tap "Copy link" instead, send the link to your phone (text it to yourself), and open it in your phone\'s browser.' },
        { term: 'Forgot the password', text: 'Just type a new one into both password boxes and hit "Set". The old one is replaced — there\'s nothing to recover.' },
        { term: 'Connected device should be removed', text: 'Use the Unpair button next to a device under "Devices". They\'ll need the password again to reconnect.' },
      ],
    },
  ],
});

const KEEP_AWAKE_OPTIONS = [
  { label: 'Off', value: 0 },
  { label: '1h', value: 1 },
  { label: '4h', value: 4 },
  { label: '8h', value: 8 },
  { label: '24h', value: 24 },
];

export default function RemoteAccessSettings({ open: settingsOpen, onReportIssue, autoOpen, onAutoOpenHandled, onLeave }: {
  /** Opens the popup at once: a page asked for it. */
  autoOpen?: boolean;
  onAutoOpenHandled?: () => void;
  /** Closing a popup that was asked for from a page goes straight back there, not to the Settings list. */
  onLeave?: () => void;
  /** The Settings panel is open (the row stays mounted while it is closed). */
  open: boolean;
  /** Both actions of a general error open the app's bug report, which also collects the logs. */
  onReportIssue: (context?: ReportContext) => void;
}) {
  // From a remote screen the host refuses these, so they stay visible but disabled, with the reason.
  const [hostOnly, setHostOnly] = useState(false);
  useEffect(() => {
    let live = true;
    let unsub: (() => void) | undefined;
    void import('../platform').then(({ isRemoteMode, onConnectionModeChange }) => {
      if (!live) return;
      setHostOnly(isRemoteMode());
      // Keep the unsubscribe, or the listener stays in the module list forever.
      unsub = onConnectionModeChange(mode => { if (live) setHostOnly(mode === 'remote'); });
    });
    return () => { live = false; unsub?.(); };
  }, []);
  const {
    config, tailscale, clients, status, loading, newPassword, setNewPassword: onSetNewPassword,
    confirmPassword, setConfirmPassword: onSetConfirmPassword, passwordStatus, copied,
    showSetupQR, setShowSetupQR: onSetShowSetupQR, showAddDevice, setShowAddDevice: onSetShowAddDevice,
    enableError, setupStatus, setupError, setupDetails, setupCheck, saveNotices,
    toggleEnabled: onToggleEnabled, turnOn: onTurnOn, setKeepAwake: onSetKeepAwake, setPassword: onSetPassword,
    runSetup: onRunSetup, cancelSetup: onCancelSetup, confirmSetup: onConfirmSetup,
    unpairDevice: onUnpairDevice, copyLink: onCopyLink, unread, retryRead, refresh,
  } = useRemoteAccess(settingsOpen);
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/remote', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  const askedFor = useRef(false);
  useEffect(() => { if (autoOpen) { askedFor.current = true; setOpen(true); onAutoOpenHandled?.(); } }, [autoOpen, onAutoOpenHandled]);
  const close = () => { setOpen(false); if (askedFor.current) { askedFor.current = false; onLeave?.(); } };
  const [revoking, setRevoking] = useState<string | null>(null);
  // Swaps the popup body to the explainer; reset on each open.
  const [showInfo, setShowInfo] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  // Dialog keeps its scroll position across a view swap, so start at the top.
  useEffect(() => {
    const region = popupRef.current?.querySelector('.dialog-scroll');
    if (region) region.scrollTop = 0;
  }, [showInfo]);

  // Add device appears at the bottom of a tall panel: scroll it into view.
  const addDeviceRef = useRef<HTMLElement>(null);
  const [justOpenedAddDevice, setJustOpenedAddDevice] = useState(false);
  useEffect(() => {
    if (!justOpenedAddDevice) return;
    // Feature-checked: jsdom and some Android WebViews lack scrollIntoView.
    addDeviceRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    setJustOpenedAddDevice(false);
  }, [justOpenedAddDevice]);

  useEffect(() => {
    if (!open) setShowInfo(false);
  }, [open]);
  // Reopened while Settings stayed open: read again (opening Settings already did the first read).
  const openedBefore = useRef(false);
  useEffect(() => { if (!settingsOpen) openedBefore.current = false; }, [settingsOpen]);
  useEffect(() => {
    if (!open) return;
    if (openedBefore.current) refresh();
    openedBefore.current = true;
  }, [open, refresh]);

  // The question, progress and result are drawn at the top; the button that asks may be far below.
  const setupRef = useRef<HTMLElement>(null);
  const setupRunning = setupStatus !== 'idle';
  useEffect(() => {
    if (setupRunning) setupRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [setupRunning]);

  const hasClients = clients.length > 0;
  // Both: a switched-on server whose port never bound is not listening, and a switched-off one has nothing to scan.
  const listening = !!config?.enabled && status?.state === 'listening';
  const canPair = !!(tailscale?.installed && tailscale?.connected && tailscale?.url && config?.hasPassword);
  // WHY: the light and its words come from the server's own state — see remoteIndicator().
  const indicator = remoteIndicator(loading, status, config?.enabled, tailscale);
  const isFullyConnected = indicator.connected;
  const statusText = !loading && unread ? 'Couldn’t load' : {
    loading: 'Loading...',
    failed: 'Not running',
    off: 'Disabled',
    connected: hasClients ? `Connected · ${clients.filter(d => d.online).length} online` : 'Connected',
    'tailscale-signed-out': 'Tailscale not connected',
    'no-tailscale': 'On · Tailscale not installed',
  }[indicator.kind];

  // Tailscale is named in the subtitle only when fully connected, to avoid "Tailscale not connected · Tailscale".
  const subtitle = isFullyConnected ? `${statusText} · Tailscale` : statusText;

  return (
    <>
      <SettingRow
        // Same icon size as other rows.
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="5" width="10" height="16" rx="2" />
            <line x1="8.5" y1="17.5" x2="9.5" y2="17.5" />
            <path d="M17 7.5a3.5 3.5 0 0 1 0 5" />
            <path d="M19.5 5a7 7 0 0 1 0 10" />
          </svg>
        }
        title="Remote access"
        // Green only when remote and Tailscale are both fully up.
        description={
          <RowStatus dotClassName={isFullyConnected ? 'bg-green-400' : 'bg-fg-muted/40'}>
            {subtitle}
          </RowStatus>
        }
        onClick={() => setOpen(true)}
      />

      {/* Both views use the Dialog's own header and scroll body. */}
      <Dialog screen="settings/remote"
        open={open}
        onClose={close}
        title={showInfo ? 'About Remote access' : 'Remote access'}
        onBack={showInfo ? () => setShowInfo(false) : undefined}
        headerActions={showInfo ? undefined : <InfoIconButton onClick={() => setShowInfo(true)} />}
        size="panel"
        fill
        panelRef={popupRef}
      >
            {showInfo ? (
              <SettingsExplainer {...remoteAccessExplainer(tailscale?.canInstall !== false)} />
            ) : (
            <div className="space-y-4">
                {loading ? (
                  <LoadingState what="remote access" />
                ) : unread ? (
                  <ErrorState mode="recoverable" variant="inline" message="Couldn’t read the remote access settings." onRetry={retryRead} />
                ) : (
                  <>
                    {/* Setup banner while no device is connected, or while setup is under way. */}
                    {(!hasClients || setupRunning) && (
                      <section ref={setupRef}>
                        <SectionLabel className="mb-2">Status</SectionLabel>
                        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
                        <p className="text-xs text-fg-2">
                          Remote access lets you use YouCoded from any device — phone, tablet, or another computer.
                        </p>

                        {/* Setup-in-motion is tested BEFORE ready, or the ready branch hides the end-of-setup result. */}
                        {setupStatus !== 'idle' ? renderSetupProgress(setupStatus, setupError, setupCheck, onRunSetup, onReportIssue, onCancelSetup, onConfirmSetup, { tailscale, details: setupDetails })
                          : tailscale?.installed && tailscale.url && config?.hasPassword ? (
                          showSetupQR && listening ? (
                            <div className="mt-2">
                              <ConnectQr url={tailscale.url} prompt="Then scan to connect:" copied={copied} onCopyLink={onCopyLink} small />
                            </div>
                          ) : (
                            <div className="space-y-2">
                              {/* Ready but no device connected yet. */}
                              <Callout tone="warning" title="Other device setup required:">
                                Download Tailscale on your other device, sign in to the same account, and make sure it&apos;s running before scanning. The page won&apos;t load without it.
                              </Callout>
                              <Button
                                onClick={async () => { onSetShowSetupQR(true); if (!listening) await onTurnOn(); }}
                                disabled={hostOnly && !listening}
                                className="w-full"
                              >
                                {/* By the switch, not by `listening`: "Turn on" beside a switch reading On makes no sense. */}
                                {config?.enabled ? 'Show QR code' : 'Turn on and show QR code'}
                              </Button>
                              {/* No QR means the server did not start: say why, beside the button that was pressed. */}
                              {/* Why it did not start is said once, under the Enabled switch just below. */}
                              {saveNotices.turnOn}
                            </div>
                          )
                        ) : renderPrerequisite(tailscale, !!config?.hasPassword, onRunSetup, onConfirmSetup)}
                        </div>
                      </section>
                    )}

                    {/* Server settings */}
                    <section>
                      <SectionLabel className="mb-2">Server</SectionLabel>

                      <div className="space-y-2">
                        {/* The whole row is clickable; SettingRow stops the toggle's click firing twice. */}
                        <SettingRow
                          variant="item"
                          title="Enabled"
                          onClick={hostOnly ? undefined : onToggleEnabled}
                          control={<Toggle enabled={!!config?.enabled} onToggle={onToggleEnabled} disabled={hostOnly} label="Remote access on" />}
                        />
                        {hostOnly && (
                          <p className="text-2xs text-fg-muted">Change these on the computer itself.</p>
                        )}
                        {/* Starting can fail (port bound, permission): the toggle snaps back, so show why. */}
                        {enableError && (
                          <FieldError as="p" size="2xs">{plainReason(enableError)}</FieldError>
                        )}
                        {saveNotices.enabled}
                        {/* Say why the port did not bind, using the system's reason when there is one. */}
                        {!enableError && status?.state === 'failed' && (
                          <FieldError as="p" size="2xs">
                            {status.reason ? `Not running: ${plainReason(status.reason)}` : 'Not running.'}
                          </FieldError>
                        )}

                        <FieldRow title="Password" hint={`At least ${MIN_REMOTE_PASSWORD_LENGTH} characters.`}>
                          <RemotePasswordFields
                            value={newPassword}
                            confirm={confirmPassword}
                            onValue={onSetNewPassword}
                            onConfirm={onSetConfirmPassword}
                            onSave={onSetPassword}
                            status={passwordStatus}
                            hasPassword={!!config?.hasPassword}
                            hostOnly={hostOnly}
                          />
                          {/* "Saved", not "Set": the button already says Set. */}
                          {config?.hasPassword && (
                            <p className="text-3xs text-fg-muted">Saved</p>
                          )}
                          {/* A real validation error, so FieldError. */}
                          {passwordStatus === 'too-short' && (
                            <FieldError as="p">Use at least {MIN_REMOTE_PASSWORD_LENGTH} characters.</FieldError>
                          )}
                          {saveNotices.password}
                          {/* The disconnect warning. */}
                          <p className="text-3xs text-fg-muted">
                            Changing the password disconnects every device; each reconnects with the new one.
                          </p>
                          {config?.weakPassword && passwordStatus !== 'too-short' && (
                            <Callout tone="warning">
                              Your current password is short. Consider setting a longer one.
                            </Callout>
                          )}
                        </FieldRow>

                        {/* Keep awake. */}
                        <div className={`${CARD_LEVEL_1} px-3 py-2`}>
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-xs text-fg-2">Keep awake</span>
                          </div>
                          <SegmentedTabs
                            variant="nested"
                            aria-label="Keep awake"
                            value={String(config?.keepAwakeHours ?? 0)}
                            onChange={(id) => onSetKeepAwake(Number(id))}
                            tabs={KEEP_AWAKE_OPTIONS.map((opt) => ({
                              id: String(opt.value),
                              label: opt.label,
                            }))}
                          />
                          {/* Otherwise first learned when the phone cannot reach the computer. */}
                          <p className="text-3xs text-fg-muted mt-1">Your phone can&apos;t reach a sleeping computer.</p>
                          {saveNotices.keepAwake}
                        </div>
                      </div>
                    </section>

                    {/* Add device needs Tailscale running, else there is no url. */}
                    {/* With no device yet, the Status card's button above already turns it on. */}
                    {canPair && (listening || hasClients) && (
                      <Button
                        onClick={async () => {
                          const next = !listening || !showAddDevice;
                          onSetShowAddDevice(next);
                          if (!listening) await onTurnOn();
                          setJustOpenedAddDevice(next);
                        }}
                        variant="secondary"
                        className="w-full py-2"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
                        </svg>
                        {config?.enabled ? 'Add device' : 'Turn on and add device'}
                      </Button>
                    )}

                    {/* Remote Clients section */}
                    {hasClients && (
                      <section>
                        <SectionLabel className="mb-2">Devices</SectionLabel>

                        <div className="space-y-2">
                          {clients.map(row => (
                            // K6: an item list is a K2 row with a status dot in the icon slot.
                            <SettingRow
                              key={row.id}
                              variant="item"
                              icon={<span className={`w-2 h-2 rounded-full shrink-0 ${row.online ? 'bg-green-400' : 'bg-fg-faint'}`} />}
                              title={row.name}
                              // An expired device is already signed out: Remove only, no confirm.
                              className={row.expired ? 'opacity-60' : ''}
                              description={row.expired ? `Signed out after ${DEVICE_EXPIRY_DAYS} days unused`
                                : revoking === row.id
                                ? 'Unpair this device? It must pair again to reconnect.'
                                : hostOnly ? `${row.online ? 'Online' : 'Offline'} · unpair on the computer itself`
                                  : `${row.online ? 'Online' : 'Offline'}${lastUsedText(row.online, row.lastSeenAt)}`}
                              // The host refuses Unpair from a remote screen.
                              control={row.expired
                                ? <Button variant="ghost" size="sm" disabled={hostOnly} aria-label={`Remove ${row.name}`} onClick={() => onUnpairDevice(row.id)}>Remove</Button>
                                : revoking === row.id
                                ? <div className="flex gap-1">
                                    <Button variant="ghost" size="sm" onClick={() => setRevoking(null)}>Cancel</Button>
                                    <Button variant="danger-outline" size="sm" onClick={() => { onUnpairDevice(row.id); setRevoking(null); }}>Confirm unpair</Button>
                                  </div>
                                : <Button variant="ghost" size="sm" disabled={hostOnly} aria-label={`Unpair ${row.name}`} onClick={() => setRevoking(row.id)}>Unpair</Button>}
                            />
                          ))}
                        </div>
                        {saveNotices.unpair}
                      </section>
                    )}

                    {showAddDevice && listening && tailscale?.url && (
                      <section ref={addDeviceRef} className={`${CARD_LEVEL_1} p-3`}>
                        <div className="flex items-center justify-between mb-2">
                          <h3 className="text-xs font-medium text-fg-2">Add device</h3>
                          {/* Closes the whole sub-panel, hence CloseButton. */}
                          <CloseButton onClick={() => onSetShowAddDevice(false)} label="Close add device" />
                        </div>
                        <ConnectQr url={tailscale.url} prompt="Then scan QR or copy link to connect:" copied={copied} onCopyLink={onCopyLink} />
                      </section>
                    )}

                    {/* Tailscale section */}
                    <section>
                      <SectionLabel className="mb-2">Tailscale</SectionLabel>

                      {tailscale?.installed ? (
                        <div className="space-y-2">
                          {/* "Installed but VPN off" is its own state. */}
                          {/* Status colour lives in the dot, never the word. */}
                          <SettingRow
                            variant="item"
                            title="Status"
                            value={
                              <RowStatus dotClassName={tailscale.connected ? 'bg-green-400' : 'bg-fg-muted/40'}>
                                {tailscale.connected
                                  ? `Connected${tailscale.hostname ? ` · ${tailscale.hostname}` : ''}`
                                  : tailscale.state === 'signed-out' ? 'Not signed in'
                                    : tailscale.state === 'stopped' ? 'Switched off'
                                      : 'Not connected'}
                              </RowStatus>
                            }
                          />
                          {/* The address with the port is what a user types into a phone. */}
                          <SettingRow
                            variant="item"
                            title="Address"
                            value={tailscale.url
                              ? <Tooltip text="Copy this address">
                                <button
                                    type="button"
                                    onClick={onCopyLink}
                                    className="font-mono text-3xs text-fg-2 hover:text-fg underline decoration-dotted underline-offset-2"
                                  >{copied ? 'Copied' : tailscale.url}</button>
                              </Tooltip>
                              : tailscale.ip ?? '—'}
                          />
                        </div>
                      ) : (
                        <div className={`${CARD_LEVEL_1} p-3`}>
                          <p className="text-xs text-fg-muted mb-2">
                            Tailscale is not installed. It creates a secure private network so you can access YouCoded from anywhere.
                          </p>
                          {/* A lone action is full width. */}
                          <Button
                            variant="secondary"
                            className="w-full"
                            onClick={onRunSetup}
                            disabled={setupStatus === 'installing' || setupStatus === 'authenticating'}
                          >
                            {setupStatus === 'installing' ? 'Installing...' : setupStatus === 'authenticating' ? 'Authenticating...' : tailscale?.canInstall === false ? 'How to install Tailscale' : 'Install Tailscale'}
                          </Button>
                        </div>
                      )}
                    </section>
                  </>
                )}
            </div>
            )}
      </Dialog>
    </>
  );
}

// The connect instructions, the QR code and Copy link: the same block after setup and under Add device.
function ConnectQr({ url, prompt, copied, onCopyLink, small }: { url: string; prompt: string; copied: boolean; onCopyLink: () => void; small?: boolean }) {
  // One code on screen at a time, so the camera cannot pick up the wrong one.
  const [getting, setGetting] = useState(false);
  return (
    <>
      {/* Tailscale must also be installed and running on the receiving device. */}
      <Callout tone="warning" title="Before scanning:" className="mb-2" actions={
        <Button variant="secondary" size="sm" onClick={() => setGetting((g) => !g)}>
          {getting ? 'Back to the connect code' : 'Get Tailscale on your phone'}
        </Button>
      }>
        Download Tailscale on your other device, sign in to the same account, and make sure it&apos;s running. The page won&apos;t load without it.
      </Callout>
      {getting ? (
        <>
          <p className="text-3xs text-fg-muted mb-2">Scan with your phone&apos;s camera to get Tailscale:</p>
          <div className="flex justify-center bg-white rounded-lg p-3 w-fit mx-auto">
            <QRCodeSVG value={TAILSCALE_DOWNLOAD} size={140} />
          </div>
          <p className="text-3xs text-fg-muted mt-2 text-center font-mono">{TAILSCALE_DOWNLOAD}</p>
        </>
      ) : (<>
      <p className="text-3xs text-fg-muted mb-2">{prompt}</p>
      <div className="flex justify-center bg-white rounded-lg p-3 w-fit mx-auto">
        <QRCodeSVG value={url} size={140} />
      </div>
      <p className="text-3xs text-fg-muted mt-2 text-center font-mono">{url}</p>
      <Button variant="secondary" size={small ? 'sm' : undefined} onClick={onCopyLink} className="w-full mt-2">
        {copied ? 'Copied!' : 'Copy link'}
      </Button>
      </>)}
    </>
  );
}
