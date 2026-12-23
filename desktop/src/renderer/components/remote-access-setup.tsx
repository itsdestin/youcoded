import { openExternalUrl } from './DeliverablesCard';
import { Button, StatusStrip, ErrorState } from './ui';
import type { ReportContext } from './development/BugReportPopup';

export interface TailscaleInfo {
  installed: boolean;
  connected: boolean;
  /** Absent means unknown (Android only sees whether the app is installed): never guess. */
  state?: 'not-installed' | 'signed-out' | 'stopped' | 'running' | 'unknown';
  ip: string | null;
  hostname: string | null;
  url: string | null;
  /** False: the app has no installer to run on this computer. Absent: assume it has. */
  canInstall?: boolean;
}

/** Where the app cannot install Tailscale: send the person to get it, then look again. */
function TailscaleByHand({ onCancel, onCheckAgain }: { onCancel: () => void; onCheckAgain: () => void }) {
  return (
    <div className="space-y-2">
      <p className="text-2xs text-fg-2">YouCoded can&apos;t install Tailscale on this computer. Install it from Tailscale&apos;s website, then check again.</p>
      <Button className="w-full" onClick={() => openExternalUrl('https://tailscale.com/download')}>
        Download Tailscale
      </Button>
      <div className="flex gap-2">
        <Button variant="secondary" onClick={onCancel} className="flex-1">Cancel</Button>
        <Button variant="secondary" onClick={onCheckAgain} className="flex-1">Check again</Button>
      </div>
    </div>
  );
}

/** What the server reports, not what settings say. No other device has been contacted. */
export interface SetupCheck {
  listening: boolean;
  address: string | null;
  /** The server's or OS's words, never invented. */
  reason: string | null;
}

export interface RemoteStatus {
  state: 'listening' | 'stopped' | 'failed';
  reason?: string;
  port: number;
}

/** Only recognised codes are translated, keeping the original; the rest passes through. */
export function plainReason(reason: string): string {
  if (/EADDRINUSE/.test(reason)) {
    return `Another program on this computer is already using that address, so remote access could not start. Close it and try again. (${reason})`;
  }
  if (/EACCES/.test(reason)) {
    return `This computer would not let YouCoded use that address. (${reason})`;
  }
  if (/EADDRNOTAVAIL/.test(reason)) {
    return `That address is not on this computer any more — Tailscale may have changed it. Try again. (${reason})`;
  }
  return reason;
}

export type SetupStatus = 'idle' | 'confirm' | 'installing' | 'authenticating' | 'checking' | 'checked' | 'error';

/** One status line and button per prerequisite. Exported for SettingsPanel.test.tsx. */
export function renderPrerequisite(
  tailscale: TailscaleInfo | null,
  hasPassword: boolean,
  onRunSetup: () => void,
  onConnect: () => void,
) {
  const notSetUp = (
    <StatusStrip tone="idle" action={<Button size="sm" onClick={onRunSetup}>Set up</Button>}>
      Not set up yet.
    </StatusStrip>
  );
  if (!tailscale?.installed) return notSetUp;
  if (tailscale.state === 'signed-out') {
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Sign in</Button>}>
        Tailscale is installed, but you&apos;re not signed in yet.
      </StatusStrip>
    );
  }
  if (tailscale.state === 'stopped') {
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Turn on</Button>}>
        Tailscale is installed, but it&apos;s switched off.
      </StatusStrip>
    );
  }
  if (!tailscale.connected) {
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Connect</Button>}>
        Tailscale is installed, but it isn&apos;t connected.
      </StatusStrip>
    );
  }
  if (!hasPassword) {
    return <StatusStrip tone="warn">Set a password below to finish enabling remote access.</StatusStrip>;
  }
  if (!tailscale.url) {
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Try again</Button>}>
        Tailscale is connected, but it hasn&apos;t given this computer an address yet.
      </StatusStrip>
    );
  }
  return notSetUp;
}

export function renderSetupProgress(
  setupStatus: SetupStatus,
  setupError: string,
  setupCheck: SetupCheck | null,
  onRunSetup: () => void,
  onReportIssue: (context?: ReportContext) => void,
  onCancelSetup: () => void,
  onConfirmSetup: () => void,
  extra: { tailscale?: TailscaleInfo | null; details?: string } = {},
) {
  // Wrapped, never passed straight to a button: it would get the click event as its context.
  const report = (diagnose: boolean) => () => onReportIssue({ surface: 'Remote access', error: extra.details, diagnose });
  if (setupStatus === 'confirm') {
    if (extra.tailscale && !extra.tailscale.installed && extra.tailscale.canInstall === false) {
      return <TailscaleByHand onCancel={onCancelSetup} onCheckAgain={onConfirmSetup} />;
    }
    return (
      <div className="space-y-2">
        <p className="text-3xs text-fg-2 text-center">This will download and install Tailscale (~50MB) for secure remote access.</p>
        {/* Said before the install: the account and the phone app were otherwise found out halfway through. */}
        <p className="text-3xs text-fg-2 text-center">You&apos;ll sign in with Google or GitHub, and your phone needs the free Tailscale app on the same account.</p>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onCancelSetup} className="flex-1">Cancel</Button>
          <Button onClick={onConfirmSetup} className="flex-1">Install</Button>
        </div>
      </div>
    );
  }
  if (setupStatus === 'installing') {
    return <StatusStrip tone="busy" detail="This may take a few minutes">Installing Tailscale…</StatusStrip>;
  }
  if (setupStatus === 'authenticating') {
    return (
      <StatusStrip tone="busy" detail="Check your browser to sign in to Tailscale"
        action={<Button size="sm" variant="secondary" onClick={onCancelSetup}>Cancel</Button>}>
        Waiting for Tailscale sign-in…
      </StatusStrip>
    );
  }
  if (setupStatus === 'checking') {
    return <StatusStrip tone="busy" detail="A few seconds. Leave YouCoded open.">Checking this computer&apos;s connection…</StatusStrip>;
  }
  if (setupStatus === 'checked' && setupCheck) {
    if (setupCheck.listening) {
      return (
        <StatusStrip tone="ok" detail="No device has connected yet — pair one below to try it.">
          {setupCheck.address ? `This computer is ready for connections at ${setupCheck.address}.` : 'This computer is ready for connections.'}
        </StatusStrip>
      );
    }
    return setupCheck.reason ? (
      <ErrorState mode="recoverable" message={plainReason(setupCheck.reason)} onRetry={onRunSetup} variant="inline" />
    ) : (
      <ErrorState
        mode="general"
        title="Remote access isn't ready yet."
        explainer="We don't know why yet. Diagnose has your assistant read the log to find out."
        onReportBug={report(false)}
        onDiagnose={report(true)}
      />
    );
  }
  if (setupStatus === 'error') {
    return setupError ? (
      <ErrorState mode="recoverable" message={plainReason(setupError)} details={extra.details} onRetry={onRunSetup} variant="inline" />
    ) : (
      <ErrorState
        mode="general"
        title="Unable to set up remote access."
        explainer="We don't know why yet. Diagnose has your assistant read the log to find out."
        details={extra.details}
        onReportBug={report(false)}
        onDiagnose={report(true)}
      />
    );
  }
  return null;
}
