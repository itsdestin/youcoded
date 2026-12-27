// The saved new-session defaults. Re-read on mount, Settings open/close, remote reconnect and
// window focus: nothing announces a save made in another window.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnRemoteReconnect } from './useOnRemoteReconnect';
import { useSettingsArrived } from '../state/settings-arrived';
import type { ModelChoice } from '../components/model/ModelPicker';

// `startModel` is the saved default across EVERY provider.
export interface SessionDefaults {
  skipPermissions: boolean;
  model: string;
  projectFolder: string;
  startModel?: ModelChoice;
  startModelLabel?: { provider: string; model: string };
}

const INITIAL: SessionDefaults = { skipPermissions: false, model: 'sonnet', projectFolder: '' };

/** Raised when something other than Settings changed the defaults (end of setup). */
export const SESSION_DEFAULTS_CHANGED_EVENT = 'youcoded:session-defaults-changed';

export function useSessionDefaults(settingsOpen: boolean): SessionDefaults {
  return useEditableSessionDefaults(settingsOpen).defaults;
}

/** For Settings, which shows a change before saving. `loaded` after the first read. */
export function useEditableSessionDefaults(settingsOpen: boolean) {
  const [defaults, setShown] = useState<SessionDefaults>(INITIAL);
  const [loaded, setLoaded] = useState(false);
  const shownJson = useRef(JSON.stringify(INITIAL));
  // Read on every focus: avoid a redundant set.
  const answered = useRef(false);
  const markLoaded = useCallback(() => { if (!answered.current) { answered.current = true; setLoaded(true); } }, []);
  // Shown ahead of the file; the next read replaces it.
  const show = useCallback((next: SessionDefaults) => {
    shownJson.current = JSON.stringify(next);
    setShown(next);
  }, []);
  // A read asked before a change can answer after it.
  const changes = useRef(0);
  const setDefaults = useCallback((next: SessionDefaults) => { changes.current++; show(next); }, [show]);
  // A failed read is not "no defaults".
  const load = useCallback(() => {
    const read = window.claude?.defaults?.get?.();
    if (!read) { markLoaded(); return; }
    const asked = changes.current;
    read.then((defs: any) => {
      // Store only real changes: this runs on every focus.
      if (!defs || asked !== changes.current) return;
      const json = JSON.stringify(defs);
      if (json === shownJson.current) return;
      show(defs);
    }).catch(() => {}).finally(markLoaded);
  }, [show, markLoaded]);
  useEffect(() => { load(); }, [settingsOpen, load]);
  useOnRemoteReconnect(load);
  useSettingsArrived(['defaultModel'], load);
  useEffect(() => {
    window.addEventListener('focus', load);
    window.addEventListener(SESSION_DEFAULTS_CHANGED_EVENT, load);
    return () => { window.removeEventListener('focus', load); window.removeEventListener(SESSION_DEFAULTS_CHANGED_EVENT, load); };
  }, [load]);
  return { defaults, setDefaults, loaded };
}
