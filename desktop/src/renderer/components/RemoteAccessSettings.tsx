// Settings → Remote access: the row and its popup.
import React, { useState, useEffect, useRef } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { lastUsedText } from './remote/last-used';
import { DEVICE_EXPIRY_DAYS } from '../../shared/remote-close-codes';
import SettingsExplainer, { InfoIconButton, type ExplainerSection } from './SettingsExplainer';
import type { ReportContext } from './development/BugReportPopup';
import { useScreenOpen } from '../shoot-mode';
import { Button, CARD_LEVEL_1, CloseButton, InputGroup, LoadingState, SegmentedTabs, Dialog, SettingRow, RowStatus, Callout, FieldError, SectionLabel, FieldRow, Tooltip } from './ui';
import { Toggle } from './settings-toggle';
import { renderPrerequisite, renderSetupProgress, plainReason } from './remote-access-setup';
import { useRemoteAccess, MIN_REMOTE_PASSWORD_LENGTH } from './use-remote-access';

// Plain-language explainer for the Remote access popup. Shown when the user
// taps the (i) icon in the popup header — see RemoteButton's `showInfo` state.
const REMOTE_ACCESS_EXPLAINER: { intro: string; sections: ExplainerSection[] } = {
  intro:
    "Remote access lets you use YouCoded from any phone, tablet, or other computer — even when you're across the world. Your main computer keeps doing all the actual work; the other device just shows you what's happening and lets you type.",
  sections: [
    {
      heading: 'What is Tailscale?',
      paragraphs: [
        "Tailscale is a free, secure tunnel that connects your devices like they're on the same WiFi, even when they're far apart. We use it because it's much safer than opening your computer to the open internet.",
        'You install it once on your main computer (that\'s what the "Set up remote access" button does), then sign in with Google or GitHub. After that, you can scan a QR code on your phone to connect.',
      ],
    },
    {
      heading: 'What the settings do',
      bullets: [
        { term: 'Enabled', text: 'Turns the remote server on or off. When off, no other device can connect to this computer.' },
        { term: 'Password', text: "A short word or phrase you'll type on your phone or tablet to prove it's really you. Required by default." },
        { term: 'Keep awake', text: "Stops your computer from going to sleep so it stays ready to respond. Set to a few hours during a session, or 'Off' to let it sleep normally." },
      ],
    },
    {
      heading: 'Common issues',
      bullets: [
        { term: '"Tailscale not installed"', text: 'Click "Set up remote access" and follow the prompts. It downloads about 50MB and asks you to sign in through a browser.' },
        { term: '"Switched off" or "Not signed in"', text: 'Tailscale is installed but not running. The Remote access panel has a button that fixes whichever one it is.' },
        { term: "Phone can't connect", text: 'Make sure Tailscale is also installed on your phone and signed in to the same account. Both devices need it running at the same time.' },
        { term: "QR code won't scan", text: 'Tap "Copy link" instead, send the link to your phone (text it to yourself), and open it in your phone\'s browser.' },
        { term: 'Forgot the password', text: 'Just type a new one into the password box and hit "Set". The old one is replaced — there\'s nothing to recover.' },
        { term: 'Connected device should be removed', text: 'Use the Disconnect button next to a device under "Connected devices". They\'ll need the password again to reconnect.' },
      ],
    },
  ],
};

const KEEP_AWAKE_OPTIONS = [
  { label: 'Off', value: 0 },
  { label: '1h', value: 1 },
  { label: '4h', value: 4 },
  { label: '8h', value: 8 },
  { label: '24h', value: 24 },
];

export default function RemoteAccessSettings({ open: settingsOpen, onReportIssue }: {
  /** The Settings panel is open (the row stays mounted while it is closed). */
  open: boolean;
  /** Both actions of a general error open the app's bug report, which also collects the logs. */
  onReportIssue: (context?: ReportContext) => void;
}) {
  // WHY the controls stay and are disabled rather than hidden: host administration is
  // refused over the remote socket, so leaving them live means a phone taps them and gets
  // an error every time; hiding them contradicts contract row R4, which promises Enabled,
  // Password and Keep awake stay exactly where they are. Disabled, with the reason, is the
  // only option that is both true and keeps the panel recognisable.
  const [hostOnly, setHostOnly] = useState(false);
  useEffect(() => {
    let live = true;
    let unsub: (() => void) | undefined;
    void import('../platform').then(({ isRemoteMode, onConnectionModeChange }) => {
      if (!live) return;
      setHostOnly(isRemoteMode());
      // WHY: keep the unsubscribe and call it on unmount, or the listener stays in the module-level list forever.
      unsub = onConnectionModeChange(mode => { if (live) setHostOnly(mode === 'remote'); });
    });
    return () => { live = false; unsub?.(); };
  }, []);
  const {
    config, tailscale, clients, status, loading, newPassword, setNewPassword: onSetNewPassword, passwordStatus, copied,
    showSetupQR, setShowSetupQR: onSetShowSetupQR, showAddDevice, setShowAddDevice: onSetShowAddDevice,
    enableError, setupStatus, setupError, setupCheck, saveNotices,
    toggleEnabled: onToggleEnabled, setKeepAwake: onSetKeepAwake, setPassword: onSetPassword,
    runSetup: onRunSetup, cancelSetup: onCancelSetup, confirmSetup: onConfirmSetup,
    unpairDevice: onUnpairDevice, copyLink: onCopyLink,
  } = useRemoteAccess(settingsOpen);
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/remote', () => setOpen(true)); // photo-only build: `shoot` opens it by name
  const [revoking, setRevoking] = useState<string | null>(null);
  // showInfo flips the popup body to the plain-language explainer view.
  // Reset to false whenever the popup re-opens so users always start on the
  // main settings, not whichever screen they last viewed.
  const [showInfo, setShowInfo] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  // WHY: Dialog owns one scroll region and keeps its position across a view swap, so a
  // sub-screen opened from the bottom of a long panel started scrolled past its own first
  // sentence. Navigating within a dialog should start at the top, like opening a page.
  useEffect(() => {
    const region = popupRef.current?.querySelector('.dialog-scroll');
    if (region) region.scrollTop = 0;
  }, [showInfo]);
  // No scroll ref here any more — Dialog owns the scroll region and its edge
  // fades for both views.

  // WHY Add device scrolls itself into view: it is appended at the BOTTOM of a panel
  // taller than the dialog, so on a normal window pressing it changed nothing you could
  // see. A tester pressed it, saw no result, and only found the QR code by scrolling.
  const addDeviceRef = useRef<HTMLElement>(null);
  const [justOpenedAddDevice, setJustOpenedAddDevice] = useState(false);
  useEffect(() => {
    if (!justOpenedAddDevice) return;
    // Feature-checked, not assumed: jsdom has no scrollIntoView, and neither did some of
    // the Android WebView builds this same bundle runs in.
    addDeviceRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    setJustOpenedAddDevice(false);
  }, [justOpenedAddDevice]);

  useEffect(() => {
    if (!open) setShowInfo(false);
  }, [open]);

  const hasClients = clients.length > 0;
  // WHY this reads `status` and not `config.enabled`: the indicator used to go green
  // because the switch was on, so a server whose port never bound still reported Connected
  // and the reason was only in a log nobody sees.
  const listening = status?.state === 'listening';
  const isFullyConnected = listening && tailscale?.installed && tailscale?.connected;
  const statusText = loading
    ? 'Loading...'
    : status?.state === 'failed'
      ? 'Not running'
      : !config?.enabled || status?.state === 'stopped'
        ? 'Disabled'
        : isFullyConnected
          ? hasClients
            ? `Connected · ${clients.filter(d => d.online).length} online`
            : 'Connected'
          : tailscale?.installed
            ? 'Tailscale not connected'
            : 'Enabled · No Tailscale';

  // Tailscale is the transport under a fully-connected session — the old UI
  // showed a separate "Tailscale" tag next to the title whenever installed;
  // folding it into the subtitle only when it adds information (fully
  // connected) avoids a redundant "Tailscale not connected · Tailscale".
  const subtitle = isFullyConnected ? `${statusText} · Tailscale` : statusText;

  return (
    <>
      <SettingRow
        // WHY: the icon slot holds the same 16px outline icon as every other
        // settings row (a phone with signal waves — "reach this computer from
        // your phone"); the status dot moved down next to the status line it
        // describes (Destin, 2026-09-16).
        icon={
          <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="5" width="10" height="16" rx="2" />
            <line x1="8.5" y1="17.5" x2="9.5" y2="17.5" />
            <path d="M17 7.5a3.5 3.5 0 0 1 0 5" />
            <path d="M19.5 5a7 7 0 0 1 0 10" />
          </svg>
        }
        title="Remote access"
        // Status dot — green when remote + Tailscale VPN fully active, gray otherwise
        description={
          <RowStatus dotClassName={isFullyConnected ? 'bg-green-400' : 'bg-fg-muted/40'}>
            {subtitle}
          </RowStatus>
        }
        onClick={() => setOpen(true)}
      />

      {/* D1, finished: BOTH views use the shell's header and scroll body now.
          The main view used to paint its own — an h2, a CloseButton, and a
          scroll-fade wrapper — which is the exact set of things D1
          exists to own, and the exact set two of SettingsPopup's seven callers
          got wrong. The body keeps the Dialog's own 16px group gap. */}
      <Dialog screen="settings/remote"
        open={open}
        onClose={() => setOpen(false)}
        title={showInfo ? 'About Remote access' : 'Remote access'}
        onBack={showInfo ? () => setShowInfo(false) : undefined}
        headerActions={showInfo ? undefined : <InfoIconButton onClick={() => setShowInfo(true)} />}
        size="panel"
        fill
        panelRef={popupRef}
      >
            {showInfo ? (
              <SettingsExplainer
                intro={REMOTE_ACCESS_EXPLAINER.intro}
                sections={REMOTE_ACCESS_EXPLAINER.sections}
              />
            ) : (
            <div className="space-y-4">
                {loading ? (
                  <LoadingState what="remote access" />
                ) : (
                  <>
                    {/* Setup banner — shown when no clients connected. WHY a
                        headed level-1 card (card-levels sweep, round 2 — this
                        replaces the fix-batch-2 "no outer box" provisional,
                        now decided): the intro text sat loose on the popup
                        background with the status strip below it and nothing
                        tying them together. One card, headed like "Server",
                        settles it — the status strip's own bg-inset already
                        reads as level-2 nested inside. */}
                    {!hasClients && (
                      <section>
                        <SectionLabel className="mb-2">Status</SectionLabel>
                        <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
                        <p className="text-xs text-fg-2">
                          Remote access lets you use YouCoded from any device — phone, tablet, or another computer.
                        </p>

                        {/* WHY setup-in-motion is tested BEFORE the ready branch: the end-of-setup
                            check is the last thing the user sees, and the moment Tailscale comes up
                            the branch below it would take over and hide the answer. */}
                        {setupStatus !== 'idle' ? renderSetupProgress(setupStatus, setupError, setupCheck, onRunSetup, onReportIssue, onCancelSetup, onConfirmSetup)
                          : tailscale?.installed && tailscale.url && config?.hasPassword ? (
                          showSetupQR ? (
                            <div className="mt-2">
                              <ConnectQr url={tailscale.url} prompt="Then scan to connect:" copied={copied} onCopyLink={onCopyLink} small />
                            </div>
                          ) : (
                            <div className="space-y-2">
                              {/* Persistent reminder — visible whenever Tailscale is ready but no device has connected yet */}
                              <Callout tone="warning" title="Other device setup required:">
                                Download Tailscale on your other device, sign in to the same account, and make sure it&apos;s running before scanning. The page won&apos;t load without it.
                              </Callout>
                              {/* Was bg-blue-600 with NO text-color class, so the
                                  label inherited the theme fg — near-black on blue
                                  on Creme. Button primary carries text-on-accent. */}
                              <Button onClick={() => onSetShowSetupQR(true)} className="w-full">
                                Set up remote access
                              </Button>
                            </div>
                          )
                        ) : renderPrerequisite(tailscale, !!config?.hasPassword, onRunSetup, onConfirmSetup)}
                        </div>
                      </section>
                    )}

                    {/* Server settings */}
                    <section>
                      {/* WHY SectionLabel + space-y-2 (fix batch 1, 2026-09-24; 8px since popup-spacing#SP-5):
                          design guide small label (normal case) and Settings
                          spacing (6px between rows) — was a hand-typed uppercase
                          eyebrow (mb-3) over rows separated by py-2 wrappers. */}
                      <SectionLabel className="mb-2">Server</SectionLabel>

                      <div className="space-y-2">
                        {/* onClick keeps the whole-row hit target the <label> used
                            to give this; SettingRow stops the toggle's own click
                            from bubbling back into it. */}
                        <SettingRow
                          variant="item"
                          title="Enabled"
                          onClick={hostOnly ? undefined : onToggleEnabled}
                          control={<Toggle enabled={!!config?.enabled} onToggle={onToggleEnabled} disabled={hostOnly} label="Remote access server enabled" />}
                        />
                        {hostOnly && (
                          <p className="text-2xs text-fg-muted">Change these on the computer itself.</p>
                        )}
                        {/* The server is started from the toggle now, so it can fail
                            (port already bound, permission denied). Show the real
                            reason here — the toggle has already snapped back off. */}
                        {enableError && (
                          <FieldError as="p" size="2xs">{plainReason(enableError)}</FieldError>
                        )}
                        {saveNotices.enabled}
                        {/* A bind failure was logged and nowhere else. Specific and accurate
                            when the OS gave us a reason; never a guess. */}
                        {!enableError && status?.state === 'failed' && (
                          <FieldError as="p" size="2xs">
                            {status.reason ? `Not running: ${plainReason(status.reason)}` : 'Not running.'}
                          </FieldError>
                        )}

                        {/* WHY FieldRow, hint above the control (fix batch 1,
                            2026-09-24 — design guide "Settings" → wide controls
                            go below the title+hint; decisions.md settings-screens
                            audit named this row's old shape — hint BELOW the
                            field — as the exact anti-pattern K2 retired
                            everywhere else. The Set button stays INSIDE the field
                            (rule: a text box with its own action). "Saved" and
                            Generate move to one row under the field instead of
                            beside the title and below-right of it. */}
                        <FieldRow title="Password" hint={`At least ${MIN_REMOTE_PASSWORD_LENGTH} characters.`}>
                          <InputGroup size="sm">
                            <InputGroup.Field
                              type="password"
                              placeholder={config?.hasPassword ? 'Change password...' : 'Set password...'}
                              value={newPassword}
                              onChange={(e) => onSetNewPassword(e.target.value)}
                              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && onSetPassword() /* not while an IME word is being confirmed (F39) */}
                              aria-label="Remote access password"
                              disabled={hostOnly}
                            />
                            {/* WHY a small FILLED button (fix batch 2, 2026-09-26 —
                                decisions.md "Button inside a text box", settings-
                                pieces#P-5): a text box's own action is a small filled
                                button inside the box at the right, like the message
                                box. It was an outlined button — Destin: "that 'set'
                                button doesn't match any existing style" (B1-5). */}
                            <Button
                              size="sm"
                              onClick={onSetPassword}
                              disabled={hostOnly || !newPassword.trim() || passwordStatus === 'saving'}
                            >
                              {passwordStatus === 'saved' ? '✓' : passwordStatus === 'saving' ? '...' : 'Set'}
                            </Button>
                          </InputGroup>
                          {/* Generate is GONE (Destin, fix batch 1 B1-5: "the generate
                              button should just be removed").
                              "Saved", not "Set": the button inside the field already
                              says Set. Grey, not green (fix batch 2): the guide keeps
                              status colours out of text. */}
                          {config?.hasPassword && (
                            <p className="text-3xs text-fg-muted">Saved</p>
                          )}
                          {/* Too-short is a real validation error, not the passive
                              hint above — FieldError, matching every other field. */}
                          {passwordStatus === 'too-short' && (
                            <FieldError as="p">Use at least {MIN_REMOTE_PASSWORD_LENGTH} characters.</FieldError>
                          )}
                          {saveNotices.password}
                          {/* The disconnect warning (2026-09-10 security review, #5). */}
                          <p className="text-3xs text-fg-muted">
                            Changing the password disconnects every device; each reconnects with the new one.
                          </p>
                          {/* A warning is the tinted notice box, not amber text (fix
                              batch 2 — design guide "Status and notices"). Same words. */}
                          {config?.weakPassword && passwordStatus !== 'too-short' && (
                            <Callout tone="warning">
                              Your current password is short. Consider setting a longer one.
                            </Callout>
                          )}
                        </FieldRow>

                        {/* Keep awake — level-1 card: was a bare div sitting loose
                            between Password's card and the background ("sits loose").
                            variant="nested" matches every other nested track. */}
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
                          {saveNotices.keepAwake}
                        </div>
                      </div>
                    </section>

                    {/* Add device — requires Tailscale running, otherwise tailscale.url is null.
                        Was a soft-blue tinted outline (bg-blue-500/10 + text-blue-400) that matched
                        no variant. Destin's call (spec §11.8 A): plain `secondary`. Unlike the
                        orange billing button, nothing here is a warning — the blue was decorative,
                        not signal. */}
                    {tailscale?.installed && tailscale?.connected && tailscale?.url && config?.hasPassword && (
                      <Button
                        onClick={() => { onSetShowAddDevice(!showAddDevice); setJustOpenedAddDevice(!showAddDevice); }}
                        variant="secondary"
                        className="w-full py-2"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
                        </svg>
                        Add device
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
                              // WHY (card #216): an expired phone is already signed out, so its row says so in
                              // plain words, sits muted, and offers only "Remove" (no confirm: nothing is lost).
                              className={row.expired ? 'opacity-60' : ''}
                              description={row.expired ? `Signed out after ${DEVICE_EXPIRY_DAYS} days unused`
                                : revoking === row.id
                                ? 'Unpair this device? It must pair again to reconnect.'
                                : hostOnly ? `${row.online ? 'Online' : 'Offline'} · unpair on the computer itself`
                                  : `${row.online ? 'Online' : 'Offline'}${lastUsedText(row.online, row.lastSeenAt)}`}
                              // WHY disabled rather than live on a phone: the host refuses this
                              // over the remote socket, exactly as it refuses the password. Left
                              // live, the row vanished from the list while the device kept full
                              // access — the refusal came back as an ordinary value and nothing
                              // read it. The refusal is a rejection now, and the button is not
                              // offered here at all.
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
                      </section>
                    )}

                    {/* Add device overlay — LEVEL-1 (card-levels sweep). */}
                    {showAddDevice && tailscale?.url && (
                      <section ref={addDeviceRef} className={`${CARD_LEVEL_1} p-3`}>
                        <div className="flex items-center justify-between mb-2">
                          <h3 className="text-xs font-medium text-fg-2">Add device</h3>
                          {/* NOT a K6 action — this dismisses the whole
                              sub-panel, so it is a CloseButton, which already
                              carries a label and a focus ring. */}
                          <CloseButton onClick={() => onSetShowAddDevice(false)} label="Close add device" />
                        </div>
                        <ConnectQr url={tailscale.url} prompt="Then scan QR or copy link to connect:" copied={copied} onCopyLink={onCopyLink} />
                      </section>
                    )}

                    {/* Tailscale section */}
                    <section>
                      <SectionLabel className="mb-2">Tailscale</SectionLabel>

                      {tailscale?.installed ? (
                        // space-y-2 (8px between neighbouring boxes, popup-spacing#SP-5) replaces the
                        // py-2 each bare row used to carry its own spacing with —
                        // the rows are carded now, so the gap belongs between
                        // them, not inside them.
                        <div className="space-y-2">
                          {/* Distinguish "installed and connected" from "installed but VPN off" —
                              previously detection conflated the two and forced the not-installed branch. */}
                          {/* K2 value rows. WHY RowStatus, not a coloured word (guide: status colour lives in the dot, never the word — matches Remote access above). */}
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
                          {/* WHY the address lives here and not only behind Add device: it
                              appeared during setup and then disappeared the moment setup
                              finished, so at the one point a user wants to type it into a
                              phone there was nowhere to look it up. An IP on its own is not
                              that address — the port is half of it — which is why this row
                              replaces the bare IP rather than sitting beside it. */}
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
                        // Level-1 card (round 4): was a bare div, the one row
                        // under this heading with no card, unlike Status/Address.
                        <div className={`${CARD_LEVEL_1} p-3`}>
                          <p className="text-xs text-fg-muted mb-2">
                            Tailscale is not installed. It creates a secure private network so you can access YouCoded from anywhere.
                          </p>
                          {/* WHY w-full (fix batch 1, 2026-09-24): the one action
                              alone on its own row — design guide "a lone action
                              is full width". */}
                          <Button
                            variant="secondary"
                            className="w-full"
                            onClick={onRunSetup}
                            disabled={setupStatus === 'installing' || setupStatus === 'authenticating'}
                          >
                            {setupStatus === 'installing' ? 'Installing...' : setupStatus === 'authenticating' ? 'Authenticating...' : 'Install Tailscale'}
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
  return (
    <>
      {/* Tailscale must also be installed and running on the receiving device. */}
      <Callout tone="warning" title="Before scanning:" className="mb-2">
        Download Tailscale on your other device, sign in to the same account, and make sure it&apos;s running. The page won&apos;t load without it.
      </Callout>
      <p className="text-3xs text-fg-muted mb-2">{prompt}</p>
      <div className="flex justify-center bg-white rounded-lg p-3 w-fit mx-auto">
        <QRCodeSVG value={url} size={140} />
      </div>
      <p className="text-3xs text-fg-muted mt-2 text-center font-mono">{url}</p>
      <Button variant="secondary" size={small ? 'sm' : undefined} onClick={onCopyLink} className="w-full mt-2">
        {copied ? 'Copied!' : 'Copy link'}
      </Button>
    </>
  );
}
