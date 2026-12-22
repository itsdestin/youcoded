// What Remote access says about getting set up: the missing prerequisite, the install in motion and the check that ends it.
import React from 'react';
import { Button, StatusStrip, ErrorState } from './ui';

export interface TailscaleInfo {
  installed: boolean;
  connected: boolean;
  /**
   * WHICH prerequisite is missing, from Tailscale's own backend state. Optional because
   * the Android bridge answers this channel too and can only see whether the app is
   * installed. Absent means "we do not know" — never a reason to guess one.
   */
  state?: 'not-installed' | 'signed-out' | 'stopped' | 'running' | 'unknown';
  ip: string | null;
  hostname: string | null;
  url: string | null;
}

/**
 * The end-of-setup check (contract row R1). It reports what the host itself says — the
 * listener's own state — never what the settings were set to. It also cannot say the
 * other device works, because no other device has been contacted.
 */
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

/**
 * The server's reason, said in words. WHY not just show what came back: a beta tester
 * reading `listen EADDRINUSE: address already in use 100.64.0.70:9900` had no idea what
 * was wrong or what to do, and the error standard asks for detail that is accurate AND
 * specific — not for the raw text of whichever layer spoke last.
 *
 * Only codes we actually recognise are translated, and the original is kept after the
 * explanation. Anything unrecognised is passed through untouched rather than described
 * with a guess.
 */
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

/**
 * The prerequisite the host can actually observe, one status line and one button each
 * (contract row R5). WHY it is driven by `tailscale.state` and not by `connected` alone:
 * "signed out" and "switched off" need different next steps, and the panel used to send
 * everyone to the same place — or, when the state was simply unknown, tell them to go
 * open an app that may not be the problem.
 *
 * Exported for `SettingsPanel.test.tsx`: these two are the whole of what the user
 * reads during setup, and reaching them through the full Settings tree would test the
 * tree instead of the copy.
 */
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
    // The honest fallback: installed, not connected, and Tailscale did not say why.
    // The old copy asserted the VPN was off and told the user to go turn it on.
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
    // Installed, connected, password set — and still no address. Tailscale's status gave no
    // IP and the fallback lookup failed too. This used to fall off the end of the function
    // to "Not set up yet." with a Set up button, which walks a fully configured machine back
    // into the installer. What is actually missing is the address, so that is what it says.
    return (
      <StatusStrip tone="warn" action={<Button size="sm" onClick={onConnect}>Try again</Button>}>
        Tailscale is connected, but it hasn&apos;t given this computer an address yet.
      </StatusStrip>
    );
  }
  return notSetUp;
}

/**
 * Setup in motion, and the check that ends it. WHY the last step is a check and not a
 * success message: the old flow said "Tailscale is connected" the moment the auth command
 * returned, which is a claim about a setting rather than about the server. It now asks the
 * host what its listener is doing and repeats that answer, and it says plainly that no
 * other device has been tried — because none has.
 */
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
    // K5. Every branch below was its own shape: centred green text, centred muted
    // text, a bare button with no message at all. The WORDS were mostly fine —
    // seven of eleven carry over verbatim. It was eleven shapes.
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
    // `{setupError || 'Setup failed'}` replaced a missing reason with a hardcoded
    // guess and left the user two words and no next step — the exact pattern
    // docs/error-message-standards.md forbids. When we HAVE the real reason we show
    // it with Retry; when we do not, we say so without inventing a cause and hand
    // over the two actions the standard mandates.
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
