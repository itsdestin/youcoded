// The saved new-session defaults (default model, project folder, skip-permissions, and the
// cross-provider start model) as this window should show them.
//
// Read on mount, whenever the Settings panel opens or closes, after a remote reconnect (one
// read lost during a drop left the new-session forms without the default project and model —
// 2026-09-11 phone pass sweep), and whenever this window regains focus.
//
// WHY focus (user-interface roadmap: "A second window keeps showing the old default model or
// project folder until its own Settings panel is opened and closed"): each window loaded the
// defaults for itself and only re-read them around ITS OWN Settings panel, so a default saved
// in one window never reached another. Nothing announces a save across windows; switching to a
// window is the moment its user can next start a session, so that is when it asks again. One
// small file read per focus. A phone's browser tab gets the same behaviour when it is brought
// back to the front.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnRemoteReconnect } from './useOnRemoteReconnect';
import type { ModelChoice } from '../components/model/ModelPicker';

// `startModel` is the saved default across EVERY provider (Assistant settings, Q-3a). The
// inferred shape had only the Claude alias, which is exactly why the setting was written,
// read back, and then ignored by every form that starts a conversation (contract R5).
export interface SessionDefaults {
  skipPermissions: boolean;
  model: string;
  projectFolder: string;
  startModel?: ModelChoice;
  startModelLabel?: { provider: string; model: string };
}

const INITIAL: SessionDefaults = { skipPermissions: false, model: 'sonnet', projectFolder: '' };

/** Raised in this window when something other than Settings changed the saved defaults (the end of setup). */
export const SESSION_DEFAULTS_CHANGED_EVENT = 'youcoded:session-defaults-changed';

export function useSessionDefaults(settingsOpen: boolean): SessionDefaults {
  return useEditableSessionDefaults(settingsOpen).defaults;
}

/** The same, for Settings, which also shows a change before it is saved. `loaded` turns true once the first read has answered. */
export function useEditableSessionDefaults(settingsOpen: boolean) {
  const [defaults, setShown] = useState<SessionDefaults>(INITIAL);
  const [loaded, setLoaded] = useState(false);
  const shownJson = useRef(JSON.stringify(INITIAL));
  // WHY a ref guard: React can redraw once for a set to the same value, and this is read on every window focus.
  const answered = useRef(false);
  const markLoaded = useCallback(() => { if (!answered.current) { answered.current = true; setLoaded(true); } }, []);
  // A value shown ahead of the file must be replaced by whatever the file says next, so it counts as "shown" here too.
  const show = useCallback((next: SessionDefaults) => {
    shownJson.current = JSON.stringify(next);
    setShown(next);
  }, []);
  // WHY counted: a read asked before a change can answer after it, with the value from before the change.
  const changes = useRef(0);
  const setDefaults = useCallback((next: SessionDefaults) => { changes.current++; show(next); }, [show]);
  // A failed read keeps what is shown: an unknown answer is not "no defaults".
  const load = useCallback(() => {
    const read = window.claude?.defaults?.get?.();
    if (!read) { markLoaded(); return; }
    const asked = changes.current;
    read.then((defs: any) => {
      // Only a real change is stored. WHY: this runs on every window focus, and a fresh
      // object with the same values would redraw the whole app on each switch back to it.
      // The file is a few small JSON fields, so comparing their JSON is exact and cheap.
      if (!defs || asked !== changes.current) return;
      const json = JSON.stringify(defs);
      if (json === shownJson.current) return;
      show(defs);
    }).catch(() => {}).finally(markLoaded);
  }, [show, markLoaded]);
  useEffect(() => { load(); }, [settingsOpen, load]);
  useOnRemoteReconnect(load);
  useEffect(() => {
    window.addEventListener('focus', load);
    window.addEventListener(SESSION_DEFAULTS_CHANGED_EVENT, load);
    return () => { window.removeEventListener('focus', load); window.removeEventListener(SESSION_DEFAULTS_CHANGED_EVENT, load); };
  }, [load]);
  return { defaults, setDefaults, loaded };
}
