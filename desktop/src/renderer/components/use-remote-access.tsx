import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { useRemoteSaves, usePasswordFailed } from '../hooks/useRemoteSaves';
import { useSaveNotice } from '../hooks/useSaveNotice';
import { isUnsupportedHere, plainMessage } from '../utils/ipc-error';
import { announce, announceFailed } from '../utils/announce';
import { ErrorState } from './ui';
import type { RemoteStatus, SetupCheck, SetupStatus, TailscaleInfo } from './remote-access-setup';
import { copyText } from './context-menu/clipboard';

export interface RemoteConfig {
  enabled: boolean;
  port: number;
  hasPassword: boolean;
  keepAwakeHours: number;
  clientCount: number;
  // Shorter than the minimum (set before the rule): a gentle note, never a forced change.
  weakPassword?: boolean;
}

/** A paired device stays listed until unpaired, even when offline. */
export interface RemoteDeviceRow {
  id: string;
  name: string;
  online: boolean;
  createdAt: number;
  lastSeenAt: number;
  /** Signed out after DEVICE_EXPIRY_DAYS unused, listed until removed. */
  expired?: boolean;
}

// How often, and for how long, the panel asks whether the browser sign-in has finished.
const SIGN_IN_POLL_MS = 2000;
const SIGN_IN_WAIT_MS = 10 * 60_000;

// Mirrors MIN_REMOTE_PASSWORD_LENGTH in main/remote-config.ts.
export const MIN_REMOTE_PASSWORD_LENGTH = 8;

/** `open` is the Settings panel: reads wait for the slide-in; closing forgets a typed password. */
export function useRemoteAccess(open: boolean) {
  const [config, setConfig] = useState<RemoteConfig | null>(null);
  const [tailscale, setTailscale] = useState<TailscaleInfo | null>(null);
  const [clients, setClients] = useState<RemoteDeviceRow[]>([]);
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordStatus, setPasswordStatus] = useState<'idle' | 'saving' | 'saved' | 'too-short'>('idle');
  const passwordResetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(passwordResetTimer.current), []);
  const [loading, setLoading] = useState(true);
  const [readFailed, setReadFailed] = useState(false);
  const [showAddDevice, setShowAddDevice] = useState(false);
  const [showSetupQR, setShowSetupQR] = useState(false);
  const [copied, setCopied] = useState(false);
  const [setupStatus, setSetupStatus] = useState<SetupStatus>('idle');
  const [setupError, setSetupError] = useState('');
  const [setupDetails, setSetupDetails] = useState<string | undefined>();
  const [setupCheck, setSetupCheck] = useState<SetupCheck | null>(null);
  const [enableError, setEnableError] = useState('');
  const { toggleEnabled: handleToggleEnabled, turnOn: switchOn, turnOnNotice, setKeepAwake: handleSetKeepAwake, enabledNotice, keepAwakeNotice } = useRemoteSaves(open, config, setConfig, setEnableError);
  const [passwordFailed, setPasswordFailed] = usePasswordFailed(open);
  useEffect(() => { if (!open) { setNewPassword(''); setConfirmPassword(''); } }, [open]); // a typed password never lingers after close
  // Editing drops the last attempt's errors: they are about other text, and Try again must not
  // save something not yet confirmed.
  const clearPasswordErrors = () => {
    setPasswordFailed(null);
    setPasswordStatus(s => (s === 'too-short' ? 'idle' : s));
  };
  const editPassword = (v: string) => { setNewPassword(v); clearPasswordErrors(); };
  const editConfirm = (v: string) => { setConfirmPassword(v); clearPasswordErrors(); };
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setShowAddDevice(false);
    setShowSetupQR(false);
    // Reset on open, so an old setup result is not shown.
    setSetupStatus('idle');
    setSetupError('');
    setSetupDetails(undefined);
    setSetupCheck(null);
    const claude = (window as any).claude;
    if (!claude?.remote) { setLoading(false); return; }
    // Deferred past the slide-in: detectTailscale stutters the panel.
    const _deferTimer = setTimeout(loadRemotePanel, 350);
    return () => clearTimeout(_deferTimer);
  }, [open]);

  // Re-run on remote reconnect; leaves setup steps alone.
  function loadRemotePanel() {
    const claude = (window as any).claude;
    if (!claude?.remote) return;
    // Settled one by one: a failed read must not throw away the others, or pass for "off".
    Promise.allSettled([
      claude.remote.getConfig(),
      claude.remote.detectTailscale(),
      claude.remote.devices?.list?.() ?? [],
      claude.remote.getStatus?.() ?? null,
    ]).then(([cfg, ts, cls, st]) => {
      if (cfg.status === 'fulfilled') setConfig(cfg.value);
      if (ts.status === 'fulfilled') setTailscale(ts.value);
      if (cls.status === 'fulfilled') setClients(cls.value as RemoteDeviceRow[]);
      if (st.status === 'fulfilled') setRemoteStatus(st.value as RemoteStatus | null);
      for (const r of [cfg, ts, cls, st]) if (r.status === 'rejected') console.warn('[remote] reading the remote access settings failed:', r.reason);
      setReadFailed(cfg.status === 'rejected' || ts.status === 'rejected');
      setLoading(false);
    });
  }
  useOnRemoteReconnect(() => { if (open) loadRemotePanel(); });

  /** For each reopening of the Remote access popup: Tailscale may have changed since Settings was opened, and an old
   *  setup result must not outlive it. A setup still under way is left alone. */
  const refresh = useCallback(() => {
    setSetupStatus((s) => (s === 'checked' || s === 'error' ? 'idle' : s));
    loadRemotePanel();
  }, []);

  const handleSetPassword = useCallback(async () => {
    if (!newPassword.trim() || confirmPassword !== newPassword) return;
    if (newPassword.length < MIN_REMOTE_PASSWORD_LENGTH) {
      setPasswordStatus('too-short');
      return;
    }
    setPasswordStatus('saving');
    setPasswordFailed(null);
    try {
      const ok = await (window as any).claude.remote.setPassword(newPassword);
      if (ok === false) { setPasswordStatus('too-short'); return; }
      // A new password disconnects every paired device.
      setConfig(prev => prev ? { ...prev, hasPassword: true, weakPassword: false } : prev);
      setNewPassword('');
      setConfirmPassword('');
      setPasswordStatus('saved');
      clearTimeout(passwordResetTimer.current);
      passwordResetTimer.current = setTimeout(() => setPasswordStatus('idle'), 2000);
    } catch (e) {
      console.warn('[remote] setting the password failed:', e);
      setPasswordStatus('idle');
      // "Unsupported here" is not a failure.
      if (!isUnsupportedHere(e)) setPasswordFailed({ details: plainMessage(e, '') || undefined });
    }
  }, [newPassword, confirmPassword]);

  // A sign-in waiting on the browser. Bumped to stop the wait (Cancel, the panel closing, a new attempt).
  const signInWait = useRef(0);
  useEffect(() => () => { signInWait.current += 1; }, [open]);

  /** `tailscale up` hands back a link at once; the person signs in later. Ask until it reads connected, so the panel
   *  never says "not signed in" while they are doing just that. False: stop here (cancelled, or gave up waiting). */
  const waitForSignIn = async (mine: number): Promise<boolean> => {
    const until = Date.now() + SIGN_IN_WAIT_MS;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, SIGN_IN_POLL_MS));
      if (mine !== signInWait.current) return false;
      // benign: a check that fails is simply asked again
      const ts = await (window as any).claude?.remote?.detectTailscale?.().catch(() => null);
      if (mine !== signInWait.current) return false;
      if (ts) setTailscale(ts);
      if (ts?.connected) return true;
    }
    setSetupStatus('idle');
    return false;
  };

  /** Signs in and waits for it. False: stop here (failed and said so, cancelled, or gave up). */
  const signIn = async (fail: (error: string, details?: string) => void): Promise<boolean> => {
    // Taken before asking: the link alone can take minutes (a password box), and Cancel must count then too.
    const mine = ++signInWait.current;
    const auth = await (window as any).claude.remote.authTailscale();
    if (mine !== signInWait.current) return false;
    if (auth?.error) { fail(String(auth.error), auth.details); return false; }
    return !auth?.url || waitForSignIn(mine);
  };

  const handleRunSetup = useCallback(() => {
    signInWait.current += 1;
    setSetupStatus('confirm');
    setSetupError('');
    setSetupDetails(undefined);
    setSetupCheck(null);
  }, []);

  const handleCancelSetup = useCallback(() => {
    signInWait.current += 1;
    setSetupStatus('idle');
    setSetupError('');
    setSetupCheck(null);
  }, []);

  const readStatus = async (): Promise<RemoteStatus | null> => {
    // benign: no status reads as not listening
    const st: RemoteStatus | null = await (window as any).claude?.remote?.getStatus?.().catch(() => null) ?? null;
    if (st) setRemoteStatus(st);
    return st;
  };
  const handleTurnOn = useCallback(async () => { await switchOn(); await readStatus(); }, [switchOn]);

  /** Reports what the listener is doing; cannot prove the other device works. */
  const runSetupCheck = useCallback(async () => {
    setSetupStatus('checking');
    const remote = (window as any).claude?.remote;
    const ts = await remote?.detectTailscale?.().catch(() => null);
    if (ts) setTailscale(ts);
    // A switched-off server is nothing to diagnose: go back to the card, whose button says it turns it on.
    // benign: unread settings leave the check to the status below
    const cfg = await remote?.getConfig?.().catch(() => null);
    if (cfg) setConfig(cfg);
    if (cfg && !cfg.enabled) { setSetupStatus('idle'); return; }
    let st = await readStatus();
    // Switched on before Tailscale was ready, so it never bound: start it now rather than wait for the retry.
    if (cfg && st && st.state !== 'listening') {
      // benign: the status read next carries the reason
      await remote?.setConfig?.({ enabled: true }).catch(() => null);
      st = await readStatus();
    }
    setSetupCheck({
      listening: st?.state === 'listening',
      address: ts?.url ?? null,
      // A missing status is no evidence of a cause: stay null.
      reason: st?.reason ?? null,
    });
    setSetupStatus('checked');
  }, []);

  const handleConfirmSetup = useCallback(async () => {
    const fail = (error: string, details?: string) => {
      setSetupError(error);
      setSetupDetails(details);
      setSetupStatus('error');
    };
    try {
      // "Check again" where the app cannot install: show that it is looking.
      if (tailscale?.canInstall === false) setSetupStatus('checking');
      const check = await (window as any).claude.remote.detectTailscale();
      if (check?.installed) {
        // Already installed: skip to auth. Sign in and Turn on use this path, so no install confirm.
        setSetupStatus('authenticating');
        setTailscale(check);
        if (!(await signIn(fail))) return;
        await runSetupCheck();
        return;
      }
      // Still not there: back to the download instructions.
      if (check?.canInstall === false) {
        setTailscale(check);
        setSetupStatus('confirm');
        return;
      }

      setSetupStatus('installing');
      const result = await (window as any).claude.remote.installTailscale();
      if (result?.success) {
        setSetupStatus('authenticating');
        if (!(await signIn(fail))) return;
        await runSetupCheck();
      } else {
        // No fallback reason: empty shows the general error with Report bug / Diagnose.
        fail(result?.error ? String(result.error) : '', result?.details);
      }
    } catch (err) {
      fail('', String(err));
    }
  }, [runSetupCheck, tailscale]);

  useEffect(() => {
    // Subscribe too: a bind failure happens once, seconds after launch.
    const off = (window as any).claude?.remote?.onStatus?.((st: RemoteStatus) => {
      setRemoteStatus(st);
      // Pushed on every connect and disconnect, so the device list follows without reopening.
      void (window as any).claude?.remote?.devices?.list?.().then((list: unknown) => {
        if (Array.isArray(list)) setClients(list as RemoteDeviceRow[]);
      }).catch((e: unknown) => console.warn('[remote] refreshing the device list failed:', e));
    });
    return () => { if (typeof off === 'function') off(); };
  }, []);

  // A device that stays paired keeps its access, so a failed unpair says so.
  const { run: runUnpair, notice: unpairNotice } = useSaveNotice(open);
  const handleUnpairDevice = useCallback(async (deviceId: string) => {
    // Keyed by device: one shared key let a later success swallow an earlier, slower failure.
    await runUnpair(`unpair:${deviceId}`, 'the unpairing', async () => {
      // Works for an offline device.
      let failure: unknown;
      const removed = await (window as any).claude.remote.devices.unpair(deviceId).catch((e: unknown) => { failure = e; return false; });
      if (removed === false) {
        // An unknown id may simply be gone already: the fresh list decides.
        const fresh = await (window as any).claude.remote.devices?.list?.().catch(() => null);
        if (Array.isArray(fresh)) {
          setClients(fresh);
          if (!fresh.some((c: { id: string }) => c.id === deviceId)) return true;
        }
        if (failure) throw failure;
        return false;
      }
      // No Undo: a connected device is told it was removed and deletes its key, so it must sign in again.
      announce('Device removed');
      setClients(prev => prev.filter(c => c.id !== deviceId));
      setConfig(prev => prev ? { ...prev, clientCount: Math.max(0, prev.clientCount - 1) } : prev);
      return true;
    }, () => {}, () => { void handleUnpairDevice(deviceId); }, "Couldn't unpair that device.");
  }, [runUnpair]);

  const handleCopyLink = useCallback(async () => {
    if (!tailscale?.url) return;
    if (!(await copyText(tailscale.url))) { announceFailed('copy'); return; }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [tailscale]);

  return {
    // Only while there is nothing to show: a failed refresh keeps the last answer.
    unread: readFailed && (!config || !tailscale),
    refresh,
    retryRead: () => { setLoading(true); loadRemotePanel(); },
    config, tailscale, clients, status: remoteStatus, loading, newPassword, setNewPassword: editPassword,
    confirmPassword, setConfirmPassword: editConfirm, passwordStatus, copied,
    showSetupQR, setShowSetupQR, showAddDevice, setShowAddDevice, enableError, setupStatus, setupError, setupDetails, setupCheck,
    saveNotices: { enabled: enabledNotice, keepAwake: keepAwakeNotice, password: passwordFailed
        ? <ErrorState variant="inline" message="Couldn't set the password." details={passwordFailed.details} onRetry={handleSetPassword} />
        : null,
      turnOn: turnOnNotice,
      unpair: clients.map((c) => <Fragment key={c.id}>{unpairNotice(`unpair:${c.id}`, 'mt-2')}</Fragment>),
    },
    toggleEnabled: handleToggleEnabled, turnOn: handleTurnOn, setKeepAwake: handleSetKeepAwake, setPassword: handleSetPassword,
    runSetup: handleRunSetup, cancelSetup: handleCancelSetup, confirmSetup: handleConfirmSetup,
    unpairDevice: handleUnpairDevice, copyLink: handleCopyLink,
  };
}
