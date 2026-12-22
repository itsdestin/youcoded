// Everything Settings → Remote access knows and does: what the computer says about the server and Tailscale, and the actions.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';
import { useRemoteSaves, usePasswordFailed } from '../hooks/useRemoteSaves';
import { isUnsupportedHere } from '../utils/ipc-error';
import { FieldError } from './ui';
import type { RemoteStatus, SetupCheck, SetupStatus, TailscaleInfo } from './remote-access-setup';

export interface RemoteConfig {
  enabled: boolean;
  port: number;
  hasPassword: boolean;
  keepAwakeHours: number;
  clientCount: number;
  // The saved password is shorter than the minimum (set before the rule, or by hand): a gentle note, never a forced
  // change.
  weakPassword?: boolean;
}

/** A paired device stays listed, Online or Offline, until it is unpaired; a live connection alone could not be
 * unpaired once it closed. */
export interface RemoteDeviceRow {
  id: string;
  name: string;
  online: boolean;
  createdAt: number;
  lastSeenAt: number;
  /** Unused for DEVICE_EXPIRY_DAYS: signed out, and listed until removed. */
  expired?: boolean;
}

// Mirrors MIN_REMOTE_PASSWORD_LENGTH in main/remote-config.ts (the renderer cannot import from main).
export const MIN_REMOTE_PASSWORD_LENGTH = 8;

/** `open` is the Settings panel: the reads wait for it to slide in, and closing it forgets a typed password. */
export function useRemoteAccess(open: boolean) {
  const [config, setConfig] = useState<RemoteConfig | null>(null);
  const [tailscale, setTailscale] = useState<TailscaleInfo | null>(null);
  const [clients, setClients] = useState<RemoteDeviceRow[]>([]);
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [passwordStatus, setPasswordStatus] = useState<'idle' | 'saving' | 'saved' | 'too-short'>('idle');
  // The timer is held so the "Saved" reset can be cancelled if the panel closes first.
  const passwordResetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(passwordResetTimer.current), []);
  const [loading, setLoading] = useState(true);
  const [showAddDevice, setShowAddDevice] = useState(false);
  const [showSetupQR, setShowSetupQR] = useState(false);
  const [copied, setCopied] = useState(false);
  const [setupStatus, setSetupStatus] = useState<SetupStatus>('idle');
  const [setupError, setSetupError] = useState('');
  const [setupCheck, setSetupCheck] = useState<SetupCheck | null>(null);
  // Populated when IPC.REMOTE_SET_CONFIG reports the server failed to bind.
  const [enableError, setEnableError] = useState('');
  const { toggleEnabled: handleToggleEnabled, setKeepAwake: handleSetKeepAwake, enabledNotice, keepAwakeNotice } = useRemoteSaves(open, config, setConfig, setEnableError);
  const [passwordFailed, setPasswordFailed] = usePasswordFailed(open);
  useEffect(() => { if (!open) setNewPassword(''); }, [open]); // a password typed (or refused) never lingers in memory after the panel closes
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setShowAddDevice(false);
    setShowSetupQR(false);
    // WHY the setup state resets on open: the check result now stays on screen instead of
    // clearing itself after three seconds, so the panel must not reopen tomorrow still
    // showing yesterday's answer.
    setSetupStatus('idle');
    setSetupError('');
    setSetupCheck(null);
    const claude = (window as any).claude;
    if (!claude?.remote) { setLoading(false); return; }
    // Fix: defer IPC calls until after the 300ms slide-in animation. detectTailscale
    // in particular blocks the main thread long enough to visibly stutter the panel.
    const _deferTimer = setTimeout(loadRemotePanel, 350);
    return () => clearTimeout(_deferTimer);
  }, [open]);

  // The panel's reads, repeatable on a remote reconnect while it is open; a re-read leaves the setup steps alone.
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
    if (!newPassword.trim()) return;
    // Checked here for the message; main enforces it too.
    if (newPassword.length < MIN_REMOTE_PASSWORD_LENGTH) {
      setPasswordStatus('too-short');
      return;
    }
    setPasswordStatus('saving');
    setPasswordFailed(false);
    try {
      const ok = await (window as any).claude.remote.setPassword(newPassword);
      if (ok === false) { setPasswordStatus('too-short'); return; }
      // A new password disconnects every paired device (the server invalidates
      // tokens). Reflect that: not weak, and no clients until they reconnect.
      setConfig(prev => prev ? { ...prev, hasPassword: true, weakPassword: false } : prev);
      setNewPassword('');
      setPasswordStatus('saved');
      clearTimeout(passwordResetTimer.current);
      passwordResetTimer.current = setTimeout(() => setPasswordStatus('idle'), 2000);
    } catch (e) {
      console.warn('[remote] setting the password failed:', e);
      setPasswordStatus('idle');
      // An "unsupported here" rejection is not a failure (owner rule: no false error warnings), same as the other notices.
      if (!isUnsupportedHere(e)) setPasswordFailed(true);
    }
  }, [newPassword]);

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

  /** After setup, ask the host what its listener is doing and repeat that, including the reason when it is not
   * listening. It cannot say the other device works. */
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
      // The server's own reason when it has one. A missing status is not evidence of a
      // cause, so it stays null and the panel says so rather than naming a culprit.
      reason: st?.reason ?? null,
    });
    setSetupStatus('checked');
  }, []);

  const handleConfirmSetup = useCallback(async () => {
    try {
      // Check if already installed before trying to install
      const check = await (window as any).claude.remote.detectTailscale();
      if (check?.installed) {
        // Already installed — skip to auth. This is also the path the Sign in and Turn
        // on buttons take, which is why it must not go through the install confirmation.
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
        // WHY not `|| 'Installation failed'`: a hardcoded fallback reason is an invented
        // cause. Empty means the installer said nothing, and the panel then shows the
        // general error with Report bug / Diagnose instead of naming a culprit.
        setSetupError(result?.error ? String(result.error) : '');
        setSetupStatus('error');
      }
    } catch (err) {
      setSetupError(String(err));
      setSetupStatus('error');
    }
  }, [runSetupCheck]);

  useEffect(() => {
    // WHY subscribe as well as fetch: a bind failure happens once, seconds after launch.
    // Fetching alone shows it only if the panel happened to be open at that moment.
    const off = (window as any).claude?.remote?.onStatus?.((st: RemoteStatus) => setRemoteStatus(st));
    return () => { if (typeof off === 'function') off(); };
  }, []);

  const handleUnpairDevice = useCallback(async (deviceId: string) => {
    // Unpairing changes the record, so it works for an offline device. The host returns false for an unknown id;
    // then, or on failure, re-read the list.
    const removed = await (window as any).claude.remote.devices.unpair(deviceId).catch(() => false);
    if (removed === false) {
      const fresh = await (window as any).claude.remote.devices?.list?.().catch(() => null);
      if (Array.isArray(fresh)) setClients(fresh);
      return;
    }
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

  return {
    config, tailscale, clients, status: remoteStatus, loading, newPassword, setNewPassword, passwordStatus, copied,
    showSetupQR, setShowSetupQR, showAddDevice, setShowAddDevice, enableError, setupStatus, setupError, setupCheck,
    saveNotices: { enabled: enabledNotice, keepAwake: keepAwakeNotice, password: passwordFailed ? <FieldError as="p">Couldn't set the password.</FieldError> : null },
    toggleEnabled: handleToggleEnabled, setKeepAwake: handleSetKeepAwake, setPassword: handleSetPassword,
    runSetup: handleRunSetup, cancelSetup: handleCancelSetup, confirmSetup: handleConfirmSetup,
    unpairDevice: handleUnpairDevice, copyLink: handleCopyLink,
  };
}
