// What a browser shows before the app when the page reaches its computer through the shim.
// The password box shows only when a password is actually needed, never while a saved key is
// signing in. Tested by tests/remote-gate.test.tsx. Only TYPES from remote-shim: the caller
// imports it dynamically so the desktop bundle never evaluates it.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { markBootReady } from './boot-ready';
import { Button, ErrorState, FieldError, TextInput } from './components/ui';
import { BrandWordmark } from './components/brand/BrandLockup';
import BrailleSpinner from './components/BrailleSpinner';
import type { RemoteConnectionState, SavedKeySignInEvent, SignInFailure } from './remote-shim';
import { DEVICE_EXPIRY_DAYS } from '../shared/remote-close-codes';

/** The shell of every pre-app screen: sign-in screens wear setup's brand look. */
function GateShell({ children, loading = false }: { children: React.ReactNode; loading?: boolean }) {
  // A screen that asks something tells the Android app the page is ready, so its loading screen
  // gives way; a "connecting…" screen leaves it covering.
  useEffect(() => { if (!loading) markBootReady(); }, [loading]);
  return (
    <div className="brand-surface absolute inset-0">
      <div className="scroll-mask absolute inset-0 overflow-y-auto">
        <div className="brand-stage">
          <BrandWordmark size="clamp(40px, min(8vh, 14vw), 64px)" tagline="stack" />
          <div className="flex flex-col items-center gap-4 w-full max-w-sm">{children}</div>
        </div>
      </div>
    </div>
  );
}

/** One white card: heading, sentence, then the actions stacked full width. */
function GateCard({ heading, line, children, role }: { heading: string; line?: React.ReactNode; children?: React.ReactNode; role?: string }) {
  return (
    <section className="brand-card w-full p-6 flex flex-col gap-4" role={role}>
      <div className="text-center">
        <h2 className="brand-heading text-xl text-fg">{heading}</h2>
        {line && <p className="mt-1 text-sm text-fg-dim">{line}</p>}
      </div>
      {children}
    </section>
  );
}

/** Full width: the one filled action in the name's gradient, others outlined. */
function GateButton({ main, ...rest }: { main?: boolean } & React.ComponentProps<typeof Button>) {
  return main
    ? <Button variant="primary" size="lg" {...rest} className="brand-primary w-full justify-center" />
    : <Button variant="secondary" size="lg" {...rest} className="w-full justify-center" />;
}

/** The part of the shim this screen drives. */
export interface RemoteGateShim {
  installShim(): void;
  connect(passwordOrToken: string, isToken?: boolean): Promise<string>;
  onConnectionStateChange(cb: (state: RemoteConnectionState) => void): void;
  retryLocalBridge(): void;
  startSavedKeySignIn(listener: (e: SavedKeySignInEvent) => void): boolean;
  retrySavedKeyNow(): void;
  stopSavedKeySignIn(): void;
  onCredentialRefused(cb: (reason: string) => void): void;
  connectToHost(host: string, port: number, password: string): Promise<void>;
  disconnectFromHost(): Promise<void>;
}

/** Why the gate shows instead of the app after the computer closed this page's connection. */
type Notice =
  // Only a reload fixes it: no password box.
  | { kind: 'reload'; heading: string; line: string }
  // The computer refused this device's key: password box, with the reason.
  | { kind: 'password'; line: string };
// 4005: this page is older than the computer's app.
const OLD_PAGE_NOTICE: Notice = { kind: 'reload', heading: 'This page needs a refresh', line: "Your computer's YouCoded was updated. Refresh to get the new page." };
// The computer closes an older connection when the same browser signs in again.
const OTHER_TAB_NOTICE: Notice = { kind: 'reload', heading: 'Open in another tab', line: 'YouCoded is open in another tab of this browser. Reload this tab to use it here instead.' };
// Signed out for 90 days of no use: say that, not the generic refusal.
const DEVICE_EXPIRED_NOTICE: Notice = { kind: 'password', line: `This device was signed out after ${DEVICE_EXPIRY_DAYS} days without use. Enter the password to connect again.` };
const KEY_REFUSED_NOTICE: Notice = { kind: 'password', line: 'This computer no longer accepts this device. Enter the password to connect again.' };
// Exported for the photo-only screen list (dev/workbench/ToastPractice).
/** Only a refused credential means the saved password is wrong; other refusals say so. */
export const savedPasswordRefusedNotice = (name: string, reason = 'invalid-credentials') =>
  reason === 'no-password-configured'
    ? `${name} has no remote access password set yet. Set one on that computer, in Settings → Remote access.`
    : ['invalid-credentials', 'revoked', 'unknown'].includes(reason)
      ? `${name} didn't accept the saved password. Update it in Settings → Connect to Desktop.`
      : reason === 'expired'
        ? `${name} signed this phone out after ${DEVICE_EXPIRY_DAYS} days without use. Enter the password again in Settings → Connect to Desktop.`
        : `${name} refused this sign-in.`;
const KEY_REFUSALS = new Set(['revoked', 'expired', 'unknown', 'invalid-credentials', 'retired']);

type Trouble = Exclude<SignInFailure['kind'], 'refused'>;

/** Each message says only what the failure proves. */
export function troubleText(kind: Trouble): string {
  switch (kind) {
    case 'unreachable': return "Can't reach your computer.";
    default: return 'Your computer closed the connection before sign-in finished.';
  }
}

/** Minimal login screen for remote browser access. */
function LoginScreen({ onLogin, notice }: { onLogin: (password: string) => Promise<void>; notice?: Notice | null }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Ask the host first: a computer with no password set can accept none. null = not heard back.
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    fetch('/remote-state', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(state => { if (live && state && typeof state.needsSetup === 'boolean') setNeedsSetup(state.needsSetup); })
      // An older host has no such endpoint: keep the password box.
      .catch(() => {});
    return () => { live = false; };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim()) return;
    setLoading(true);
    setError(null);
    try {
      await onLogin(password);
    } catch (err: any) {
      const failure: SignInFailure | undefined = err?.signInFailure;
      // Not "Invalid password" for everything: a phone with no signal is not a wrong password.
      setError(
        failure?.kind === 'refused'
          ? failure.reason === 'no-password-configured'
            ? 'This computer has no remote access password yet. Set one on the computer itself, in Settings → Remote access.'
            : failure.reason === 'invalid-credentials'
              ? 'Invalid password'
              // The computer pauses tries after repeated wrong ones.
              : failure.reason === 'too-many-attempts'
                ? 'Too many wrong passwords. Wait a few minutes and try again.'
                : 'Your computer refused this sign-in.'
          : failure
            ? troubleText(failure.kind)
            : "Couldn't sign in."
      );
      setLoading(false);
    }
  };

  if (notice?.kind === 'reload') {
    // No password box: only a reload fixes an old or taken-over page.
    return (
      <GateShell>
        <GateCard heading={notice.heading} line={notice.line} role="status">
          <GateButton main type="button" onClick={() => window.location.reload()}>Reload this tab</GateButton>
        </GateCard>
      </GateShell>
    );
  }

  if (needsSetup) {
    // No password on the host, so nothing to type: it moves forward on the computer.
    return (
      <GateShell>
        <GateCard
          heading="No password set yet"
          line="On the computer itself, open Settings → Remote access and set a password. Then reload this page."
        />
      </GateShell>
    );
  }

  return (
    <GateShell>
      <form onSubmit={handleSubmit} className="brand-card w-full p-6 flex flex-col gap-4">
        <div className="text-center">
          <h2 className="brand-heading text-xl text-fg">Connect to your computer</h2>
          <p className="mt-1 text-sm text-fg-dim" role={notice ? 'status' : undefined}>
            {notice?.line ?? 'Enter the password you set for remote access.'}
          </p>
        </div>
        {/* The guide's text box: its name above it, its error under it (Text and numbers). */}
        <div className="flex flex-col gap-2">
          <label htmlFor="remote-password" className="text-xs font-medium text-fg-dim">Password</label>
          <TextInput
            id="remote-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
            disabled={loading}
          />
          {/* FieldError: the design guide's error line */}
          {error && <FieldError as="p" size="2xs">{error}</FieldError>}
        </div>
        <GateButton main type="submit" disabled={loading}>{loading ? 'Connecting…' : 'Connect'}</GateButton>
      </form>
    </GateShell>
  );
}

/** Connecting with nothing to decide. */
function GateConnecting({ label }: { label: string }) {
  return (
    <GateShell loading>
      <h1 className="brand-heading text-2xl text-fg inline-flex items-center gap-3" role="status">
        <BrailleSpinner size="lg" />
        {label}
      </h1>
    </GateShell>
  );
}

/** The saved key is signing in. No password box. Also the Android app returning to its last
*  computer (`computerName` set; the way out is the phone). */
function SavedKeyScreen({ trouble, attempting, onTryNow, onPassword, computerName, otherLabel = 'Enter password instead' }: {
  trouble: Trouble | null;
  /** "Try now" was pressed and that attempt has not finished. */
  attempting: boolean;
  onTryNow: () => void;
  onPassword: () => void;
  /** The saved computer's own name, when the Android app is going back to it. */
  computerName?: string;
  otherLabel?: string;
}) {
  if (!trouble) return <GateConnecting label={computerName ? `Connecting to ${computerName}…` : 'Connecting to your computer…'} />;
  const heading = attempting ? 'Trying to connect…' : computerName ? `Can't reach ${computerName}` : troubleText(trouble).replace(/\.$/, '');
  return (
    <GateShell>
      <GateCard heading={heading} line="It keeps trying by itself every few seconds." role="status">
        <GateButton main onClick={onTryNow} disabled={attempting}>Try again</GateButton>
        {/* The saved key is kept: a reload tries it once more. */}
        <GateButton onClick={onPassword}>{otherLabel}</GateButton>
      </GateCard>
    </GateShell>
  );
}

/** A saved row from the phone's computer list, password included. */
interface SavedComputer { name: string; host: string; port: number; password: string }

/** Retry delays by attempt; the last repeats. */
const COMPUTER_RETRY_MS = [5_000, 10_000, 20_000, 30_000];

/** The last-used computer if still listed. Never throws. */
async function findLastComputer(): Promise<SavedComputer | null> {
  const { lastComputer } = await import('./last-computer');
  const last = lastComputer();
  if (!last) return null;
  try {
    const reply = await (window as any).claude?.android?.getPairedDevices?.();
    const list: SavedComputer[] = reply?.devices ?? reply ?? [];
    return list.find((d) => d.host === last.host && d.port === last.port) ?? null;
  } catch {
    return null;
  }
}

/** How long a saved-key sign-in shows only the spinner before it says what it is doing. */
const CONNECTING_WORDS_AFTER_MS = 1500;

/**
* The page's boot spinner (index.html) drawn by React, so a refresh looks like one load.
* Not id="boot": dev-mount-probe.ts reads that element's absence as "React mounted".
*/
function BootSpinner({ label }: { label: string }) {
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  return (
    <div className="fixed inset-0 flex items-center justify-center" role="status" aria-label={label}>
      <div
        style={{
          width: 28, height: 28, borderRadius: '50%',
          border: '2px solid rgba(255, 255, 255, 0.15)', borderTopColor: 'rgba(255, 255, 255, 0.7)',
          animation: reduced ? 'none' : 'boot-spin 0.7s linear infinite',
        }}
      />
    </div>
  );
}

/** `pending` until the shim has loaded; then whether a saved key is being tried, and how it went. */
type SavedKey = 'pending' | 'none' | 'connecting' | Trouble;

/** Owns connection state before the app exists. Once connected the app stays through drops. */
export function RemoteGate({ isAndroid, loadShim, renderApp }: {
  isAndroid: boolean;
  loadShim: () => Promise<RemoteGateShim>;
  renderApp: () => React.ReactNode;
}) {
  const [shim, setShim] = useState<RemoteGateShim | null>(null);
  const [connected, setConnected] = useState(false);
  const [hasConnectedOnce, setHasConnectedOnce] = useState(false);
  const [savedKey, setSavedKey] = useState<SavedKey>('pending');
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempting, setAttempting] = useState(false);
  // Why the password box is back, when the computer stopped accepting this device.
  const [notice, setNotice] = useState<Notice | null>(null);
  // A saved-key sign-in still going after CONNECTING_WORDS_AFTER_MS.
  const [slow, setSlow] = useState(false);
  // Android only: returning to the last computer. The app waits for the answer, or it would
  // show the phone's own conversations and could send a message to the wrong place.
  const [resume, setResume] = useState<'pending' | 'none' | SavedComputer>(isAndroid ? 'pending' : 'none');
  const [computerTrouble, setComputerTrouble] = useState(false);
  const [computerAttempting, setComputerAttempting] = useState(false);
  const computerRetry = useRef<{ timer: ReturnType<typeof setTimeout> | null; n: number; cancelled: boolean }>({ timer: null, n: 0, cancelled: false });

  const tryComputer = useCallback(async (s: RemoteGateShim, c: SavedComputer) => {
    const r = computerRetry.current;
    if (r.timer) { clearTimeout(r.timer); r.timer = null; }
    setComputerAttempting(true);
    try {
      await s.connectToHost(c.host, c.port, c.password);
      // "Use this phone only" pressed meanwhile: honour it.
      if (r.cancelled) { await s.disconnectFromHost().catch(() => {}); return; }
      setResume('none');
    } catch (err: any) {
      if (r.cancelled) return;
      if (err?.cleartextRefused) {
        // A non-Tailscale address can never connect: open the phone's runtime and say why.
        setResume('none');
        const { announce } = await import('./utils/announce');
        window.setTimeout(() => announce(String(err.message), { durationMs: 8000, untilClosed: true }), 1500);
        return;
      }
      if (err?.signInFailure?.kind === 'refused') {
        // A changed password will not fix itself.
        setResume('none');
        const { announce } = await import('./utils/announce');
        // After the app has mounted its toast; untilClosed because it needs action.
        window.setTimeout(() => announce(savedPasswordRefusedNotice(c.name, String(err.signInFailure.reason)), { durationMs: 8000, untilClosed: true }), 1500);
        return;
      }
      setComputerTrouble(true);
      const delay = COMPUTER_RETRY_MS[Math.min(r.n++, COMPUTER_RETRY_MS.length - 1)];
      r.timer = setTimeout(() => { void tryComputer(s, c); }, delay);
    } finally {
      setComputerAttempting(false);
    }
  }, []);

  const choosePhoneOnly = useCallback(async () => {
    const r = computerRetry.current;
    r.cancelled = true;
    if (r.timer) { clearTimeout(r.timer); r.timer = null; }
    const { forgetLastComputer } = await import('./last-computer');
    forgetLastComputer();
    setResume('none');
  }, []);

  useEffect(() => () => { const t = computerRetry.current.timer; if (t) clearTimeout(t); }, []);

  // The phone's own runtime answered: is there a computer to go back to?
  useEffect(() => {
    if (!isAndroid || !shim || !connected || resume !== 'pending') return;
    void findLastComputer().then((c) => {
      if (!c) { setResume('none'); return; }
      setResume(c);
      void tryComputer(shim, c);
    });
  }, [isAndroid, shim, connected, resume, tryComputer]);
  useEffect(() => {
    if (savedKey !== 'connecting') { setSlow(false); return; }
    const timer = setTimeout(() => setSlow(true), CONNECTING_WORDS_AFTER_MS);
    return () => clearTimeout(timer);
  }, [savedKey]);

  useEffect(() => {
    void loadShim().then((s) => {
      s.installShim();
      s.onConnectionStateChange((state) => {
        const isConnected = state === 'connected';
        setConnected(isConnected);
        if (isConnected) setHasConnectedOnce(true);
      });
      // The computer stopped accepting this device after connecting: leave the app so the password
      // can be typed. Android returns to its own runtime by itself.
      s.onCredentialRefused((reason) => {
        if (isAndroid) return;
        setConnected(false);
        setHasConnectedOnce(false);
        setSavedKey('none');
        setNotice(reason === 'replaced' ? OTHER_TAB_NOTICE : reason === 'unsupported-version' ? OLD_PAGE_NOTICE : reason === 'expired' ? DEVICE_EXPIRED_NOTICE : KEY_REFUSALS.has(reason) ? KEY_REFUSED_NOTICE : null);
      });
      setShim(s);
      // Android: the local bridge may not be listening yet; retry with backoff.
      if (isAndroid) {
        s.connect('android-local', false).catch((err) => {
          console.error('Android auto-connect failed:', err);
          s.retryLocalBridge();
        });
        setSavedKey('none');
        return;
      }
      const started = s.startSavedKeySignIn((e) => {
        setAttempting(false);
        setSavedKey(e.type === 'refused' ? 'none' : e.kind);
        // Timed out at page load: say why before asking for the password.
        if (e.type === 'refused' && e.reason === 'expired') setNotice(DEVICE_EXPIRED_NOTICE);
      });
      setSavedKey(started ? 'connecting' : 'none');
    }).catch((err) => {
      // A shim that failed to load would leave "Loading YouCoded" for good.
      console.error('[remote-gate] could not start the page', err);
      setLoadFailed(true);
    });
    // Once per page: the shim is a module singleton.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleLogin = useCallback(async (password: string) => {
    if (!shim) return;
    await shim.connect(password);
  }, [shim]);

  // Android: going back to the last computer, before the app shows anything.
  if (isAndroid && shim && typeof resume === 'object') {
    return (
      <SavedKeyScreen
        trouble={computerTrouble ? 'unreachable' : null}
        attempting={computerAttempting && computerTrouble}
        computerName={resume.name}
        otherLabel="Use this phone only"
        onTryNow={() => { void tryComputer(shim, resume); }}
        onPassword={() => { void choosePhoneOnly(); }}
      />
    );
  }

  // Stay on the app through transient disconnections.
  if ((connected || hasConnectedOnce) && resume === 'none') return <>{renderApp()}</>;

  if (loadFailed) {
    // Unknown cause; reloading is the one thing that can help.
    return (
      <div className="fixed inset-0 flex items-center justify-center p-4">
        <div className="w-full max-w-md">
          <ErrorState
            title="YouCoded didn’t finish loading"
            explainer="The page didn’t finish starting. Try again."
            onRetry={() => window.location.reload()}
          />
        </div>
      </div>
    );
  }
  if (!shim || savedKey === 'pending') return <BootSpinner label="Loading YouCoded" />;

  // Android never shows the password screen. Do not mount App before auth completes: calls made
  // before it are dropped by the host and time out silently after 30s.
  if (isAndroid) {
    return <GateConnecting label="Starting YouCoded…" />;
  }

  if (savedKey === 'connecting' && !slow) return <BootSpinner label="Connecting to your computer" />;

  if (savedKey !== 'none') {
    return (
      <SavedKeyScreen
        trouble={savedKey === 'connecting' ? null : savedKey}
        attempting={attempting}
        onTryNow={() => { setAttempting(true); shim.retrySavedKeyNow(); }}
        onPassword={() => { shim.stopSavedKeySignIn(); setSavedKey('none'); }}
      />
    );
  }

  return <LoginScreen onLogin={handleLogin} notice={notice} />;
}
