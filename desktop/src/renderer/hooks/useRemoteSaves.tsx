import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSaveNotice } from './useSaveNotice';

/**
* The Remote access panel's two quick saves with "Couldn't save" notices. `config` changes only once a save answers, so the
* controls show the last value really saved.
*/
export function useRemoteSaves<C extends { enabled?: boolean }>(
  open: boolean, config: C | null, setConfig: React.Dispatch<React.SetStateAction<C | null>>, setEnableError: (e: string) => void,
) {
  const { run, notice } = useSaveNotice(open);
  const configRef = useRef(config);
  configRef.current = config;
  const noSnap = () => { /* the control shows config, which did not change */ };

  const toggleEnabled = useCallback(async () => {
    const current = configRef.current;
    if (!current) return;
    setEnableError('');
    void run('enabled', 'the remote access setting', async () => {
      const updated = await (window as any).claude.remote.setConfig({ enabled: !current.enabled });
      // Main rolls `enabled` back if the server can't bind.
      if (updated?.error) setEnableError(String(updated.error));
      setConfig((prev) => (prev ? { ...prev, ...updated } : prev));
    }, noSnap, () => { void toggleEnabled(); });
  }, [run, setConfig, setEnableError]);

  // Switches the server on, or starts one that is switched on but never bound. Its own notice: it is pressed far from the switch.
  const turnOn = useCallback(async () => {
    setEnableError('');
    await run('turnOn', 'the remote access setting', async () => {
      const updated = await (window as any).claude.remote.setConfig({ enabled: true });
      if (updated?.error) setEnableError(String(updated.error));
      setConfig((prev) => (prev ? { ...prev, ...updated } : prev));
    }, noSnap, () => { void turnOn(); });
  }, [run, setConfig, setEnableError]);

  const setKeepAwake = useCallback(async (hours: number) => {
    await run('keepAwake', 'the keep awake setting', async () => {
      const updated = await (window as any).claude.remote.setConfig({ keepAwakeHours: hours });
      setConfig((prev) => (prev ? { ...prev, ...updated } : prev));
    }, noSnap, () => { void setKeepAwake(hours); });
  }, [run, setConfig]);

  return { toggleEnabled, turnOn, turnOnNotice: notice('turnOn', 'mt-1'), setKeepAwake, enabledNotice: notice('enabled', 'mt-1'), keepAwakeNotice: notice('keepAwake', 'mt-2') };
}

/** Cleared on the next try, on an edit and on close. */
export function usePasswordFailed(open: boolean) {
  const [failed, setFailed] = useState<{ details?: string } | null>(null);
  useEffect(() => { setFailed(null); }, [open]);
  return [failed, setFailed] as const;
}
