import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { useRemoteSaves, usePasswordFailed } from '../hooks/useRemoteSaves';
import { isUnsupportedHere, plainMessage } from '../utils/ipc-error';
import { announce } from '../utils/announce';
import { ErrorState } from './ui';
import type { RemoteStatus, SetupCheck, SetupStatus, TailscaleInfo } from './remote-access-setup';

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
  // The device the computer did not remove, shown until another removal or the panel closes.
  const [removeFailedId, setRemoveFailedId] = useState<string | null>(null);
  const [passwordStatus, setPasswordStatus] = useState<'idle' | 'saving' | 'saved' | 'too-short'>('idle');
  const passwordResetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(passwordResetTimer.current), []);
  const [loading, setLoading] = useState(true);
  const [showAddDevice, setShowAddDevice] = useState(false);
  const [showSetupQR, setShowSetupQR] = useState(false);
  const [copied, setCopied] = useState(false);
  const [setupStatus, setSetupStatus] = useState<SetupStatus>('idle');
  const [setupError, setSetupError] = useState('');
  const [setupCheck, setSetupCheck] = useState<SetupCheck | null>(null);
  const [enableError, setEnableError] = useState('');
  const { toggleEnabled: handleToggleEnabled, setKeepAwake: handleSetKeepAwake, enabledNotice, keepAwakeNotice } = useRemoteSaves(open, config, setConfig, setEnableError);
  const [passwordFailed, setPasswordFailed] = usePasswordFailed(open);
  useEffect(() => { if (!open) { setNewPassword(''); setConfirmPassword(''); setRemoveFailedId(null); } }, [open]); // a typed password never lingers after close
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
    Promise.all([
      claude.remote.getConfig(),
      claude.remote.detectTailscale(),
      claude.remote.devices?.list?.() ?? [],
      claude.remote.getStatus?.() ?? null,
    ]).then(([cfg, ts, cls, st]: [RemoteConfig, TailscaleInfo, RemoteDeviceRow[], RemoteStatus | null]) => {
      setConfig(cfg);
      setTailscale(ts);
      setClients(cls);
      setRemoteStatus(st);
      setLoading(false);
    }).catch(() => setLoading(false));
  }
  useOnRemoteReconnect(() => { if (open) loadRemotePanel(); });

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

  const handleRunSetup = useCallback(() => {
    setSetupStatus('confirm');
    setSetupError('');
    setSetupCheck(null);
  }, []);

  const handleCancelSetup = useCallback(() => {
    setSetupStatus('idle');
    setSetupError('');
    setSetupCheck(null);
  }, []);

  /** Reports what the listener is doing; cannot prove the other device works. */
  const runSetupCheck = useCallback(async () => {
    setSetupStatus('checking');
    const remote = (window as any).claude?.remote;
    const ts = await remote?.detectTailscale?.().catch(() => null);
    if (ts) setTailscale(ts);
    const st: RemoteStatus | null = await remote?.getStatus?.().catch(() => null) ?? null;
    if (st) setRemoteStatus(st);
    setSetupCheck({
      listening: st?.state === 'listening',
      address: ts?.url ?? null,
      // A missing status is no evidence of a cause: stay null.
      reason: st?.reason ?? null,
    });
    setSetupStatus('checked');
  }, []);

  const handleConfirmSetup = useCallback(async () => {
    try {
      const check = await (window as any).claude.remote.detectTailscale();
      if (check?.installed) {
        // Already installed: skip to auth. Sign in and Turn on use this path, so no install confirm.
        setSetupStatus('authenticating');
        setTailscale(check);
        const auth = await (window as any).claude.remote.authTailscale();
        if (auth?.error) {
          setSetupError(String(auth.error));
          setSetupStatus('error');
          return;
        }
        await runSetupCheck();
        return;
      }

      setSetupStatus('installing');
      const result = await (window as any).claude.remote.installTailscale();
      if (result?.success) {
        setSetupStatus('authenticating');
        const auth = await (window as any).claude.remote.authTailscale();
        if (auth?.error) {
          setSetupError(String(auth.error));
          setSetupStatus('error');
          return;
        }
        await runSetupCheck();
      } else {
        // No fallback reason: empty shows the general error with Report bug / Diagnose.
        setSetupError(result?.error ? String(result.error) : '');
        setSetupStatus('error');
      }
    } catch (err) {
      setSetupError(String(err));
      setSetupStatus('error');
    }
  }, [runSetupCheck]);

  useEffect(() => {
    // Subscribe too: a bind failure happens once, seconds after launch.
    const off = (window as any).claude?.remote?.onStatus?.((st: RemoteStatus) => setRemoteStatus(st));
    return () => { if (typeof off === 'function') off(); };
  }, []);

  const handleUnpairDevice = useCallback(async (deviceId: string) => {
    setRemoveFailedId(null);
    let removed = false;
    try {
      removed = (await (window as any).claude.remote.devices.unpair(deviceId)) === true;
    } catch (e) {
      console.warn('[remote] removing a device failed:', e);
      if (isUnsupportedHere(e)) return; // the remote shim already said so
    }
    if (!removed) {
      // Works for an offline device; false also means "already gone", so look before saying anything.
      let fresh: RemoteDeviceRow[] | null = null;
      try {
        fresh = await (window as any).claude.remote.devices.list();
      } catch (e) {
        console.warn('[remote] re-reading the device list failed:', e);
      }
      if (Array.isArray(fresh)) setClients(fresh);
      if (!Array.isArray(fresh) || fresh.some((c) => c.id === deviceId)) setRemoveFailedId(deviceId);
      return;
    }
    // No Undo: a connected device is told it was removed and deletes its key, so it must sign in again.
    announce('Device removed');
    setClients(prev => prev.filter(c => c.id !== deviceId));
    setConfig(prev => prev ? { ...prev, clientCount: Math.max(0, prev.clientCount - 1) } : prev);
  }, []);

  const handleCopyLink = useCallback(() => {
    if (tailscale?.url) {
      navigator.clipboard.writeText(tailscale.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [tailscale]);

  const removeFailed = clients.find((c) => c.id === removeFailedId);

  return {
    config, tailscale, clients, status: remoteStatus, loading, newPassword, setNewPassword: editPassword,
    confirmPassword, setConfirmPassword: editConfirm, passwordStatus, copied,
    showSetupQR, setShowSetupQR, showAddDevice, setShowAddDevice, enableError, setupStatus, setupError, setupCheck,
    saveNotices: { enabled: enabledNotice, keepAwake: keepAwakeNotice, password: passwordFailed
        ? <ErrorState variant="inline" message="Couldn't set the password." details={passwordFailed.details} onRetry={handleSetPassword} />
        : null,
      remove: removeFailed
        ? <ErrorState variant="inline" message={`Couldn't remove ${removeFailed.name}.`} onRetry={() => handleUnpairDevice(removeFailed.id)} />
        : null,
    },
    toggleEnabled: handleToggleEnabled, setKeepAwake: handleSetKeepAwake, setPassword: handleSetPassword,
    runSetup: handleRunSetup, cancelSetup: handleCancelSetup, confirmSetup: handleConfirmSetup,
    unpairDevice: handleUnpairDevice, copyLink: handleCopyLink,
  };
}
