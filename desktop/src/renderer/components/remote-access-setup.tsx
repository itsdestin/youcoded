// What Remote access says about getting set up: the missing prerequisite, the install in motion and the check that ends it.
import { Button, StatusStrip, ErrorState } from './ui';

export interface TailscaleInfo {
  installed: boolean;
  connected: boolean;
  /** Which prerequisite is missing, from Tailscale's own state. Absent means unknown (Android can only see whether
   * the app is installed), so never guess a reason. */
  state?: 'not-installed' | 'signed-out' | 'stopped' | 'running' | 'unknown';
  ip: string | null;
  hostname: string | null;
  url: string | null;
}

/** What the server itself reports, never what the settings say. It cannot say another device works: none has been
 * contacted. */
export interface SetupCheck {
  listening: boolean;
  /** The address a device would open, when there is one. */
  address: string | null;
  /** Why it is not listening, in the words the server or the OS used. Never invented. */
  reason: string | null;
}

/** What the listener is actually doing, straight from the server. */
export interface RemoteStatus {
  state: 'listening' | 'stopped' | 'failed';
  reason?: string;
  port: number;
}

/** The server's reason in words. Only recognised codes are translated, keeping the original after; anything else
 * passes through untouched. */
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

/** One status line and one button per prerequisite, driven by `tailscale.state`: signed out and switched off need
 * different next steps. Exported for SettingsPanel.test.tsx. */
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
    // Installed and not connected, with no reason given.
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Connect</Button>}>
        Tailscale is installed, but it isn&apos;t connected.
      </StatusStrip>
    );
  }
  if (!hasPassword) {
    // Connected, but nothing can pair without a password — the field is directly below.
    return <StatusStrip tone="warn">Set a password below to finish enabling remote access.</StatusStrip>;
  }
  if (!tailscale.url) {
    // Connected with a password but no address: say the address is what is missing, rather than restarting setup.
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Try again</Button>}>
        Tailscale is connected, but it hasn&apos;t given this computer an address yet.
      </StatusStrip>
    );
  }
  return notSetUp;
}

/** Setup in progress, ending in a check: it repeats what the server is doing and says no other device has been
 * tried. */
export function renderSetupProgress(
  setupStatus: SetupStatus,
  setupError: string,
  setupCheck: SetupCheck | null,
  onRunSetup: () => void,
  onReportIssue: () => void,
  onCancelSetup: () => void,
  onConfirmSetup: () => void,
) {
  if (setupStatus === 'confirm') {
    return (
      <div className="space-y-2">
        <p className="text-3xs text-fg-2 text-center">This will download and install Tailscale (~50MB) for secure remote access.</p>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onCancelSetup} className="flex-1">Cancel</Button>
          <Button onClick={onConfirmSetup} className="flex-1">Install</Button>
        </div>
      </div>
    );
  }
  if (setupStatus === 'installing') {
    // Each state is one status strip.
    return <StatusStrip tone="busy" detail="This may take a few minutes">Installing Tailscale…</StatusStrip>;
  }
  if (setupStatus === 'authenticating') {
    return <StatusStrip tone="busy" detail="Check your browser to sign in to Tailscale">Waiting for Tailscale sign-in…</StatusStrip>;
  }
  if (setupStatus === 'checking') {
    return <StatusStrip tone="busy" detail="A few seconds. Leave YouCoded open.">Checking this computer&apos;s connection…</StatusStrip>;
  }
  if (setupStatus === 'checked' && setupCheck) {
    if (setupCheck.listening) {
      return (
        <StatusStrip tone="ok" detail="No device has connected yet — pair one below to try it.">
          {setupCheck.address ? `This computer is listening at ${setupCheck.address}.` : 'This computer is listening.'}
        </StatusStrip>
      );
    }
    return setupCheck.reason ? (
      <ErrorState mode="recoverable" message={plainReason(setupCheck.reason)} onRetry={onRunSetup} variant="inline" />
    ) : (
      <ErrorState
        mode="general"
        title="Remote access isn't listening yet."
        explainer="We don't know why yet. Diagnose sends the log to Claude to find out."
        onReportBug={onReportIssue}
        onDiagnose={onReportIssue}
      />
    );
  }
  if (setupStatus === 'error') {
    // With a reason, show it with Retry; without one, say so and offer Report bug and Diagnose (docs/error-message-
    // standards.md).
    return setupError ? (
      <ErrorState mode="recoverable" message={plainReason(setupError)} onRetry={onRunSetup} variant="inline" />
    ) : (
      <ErrorState
        mode="general"
        title="Unable to set up remote access."
        explainer="The installer didn't say why. Diagnose sends the log to Claude to find out."
        onReportBug={onReportIssue}
        onDiagnose={onReportIssue}
      />
    );
  }
  return null;
}
