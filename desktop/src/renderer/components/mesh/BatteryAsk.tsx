// BatteryAsk.tsx — the one-time popup right after a device is paired (design-2 S-1, Destin picked "popup"): on a PHONE, ask whether YouCoded may keep running in the background, so syncing does not stop when the app is closed.
// Shown only when the phone can be exempt (`available`), is not exempt yet, and has not been asked before (`shown`, kept by the engine so it is asked ONCE per phone). Either answer marks it shown.
// WHY the status is read again when the app comes back to the front: the system's own question is answered outside the app and the engine sends no push for it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog, OneJobCard, OneJobText, SettingRow } from '../ui';
import { Toggle } from '../settings-toggle';
import { useScreenOpen } from '../../shoot-mode';
import { batteryWords as B } from './mesh-words';

const bridge = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);

/** The popup itself (drawn alone by the screens). */
function BatteryAskCard({ open, stillLimited, onAllow, onLater, onClose }: { open: boolean; stillLimited: boolean; onAllow: () => void; onLater: () => void; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} size="panel" title={B.title} screen="settings/devices-battery">
      <OneJobCard actions={stillLimited
        ? <Button variant="primary" onClick={onClose}>{B.done}</Button>
        : <><Button variant="primary" onClick={onAllow}>{B.allow}</Button><Button variant="secondary" onClick={onLater}>{B.later}</Button></>}>
        <OneJobText><p>{stillLimited ? B.stillLimited : B.body}</p></OneJobText>
      </OneJobCard>
    </Dialog>
  );
}

/** Asks the engine once `trigger` turns true (a pairing just succeeded here). Draws nothing otherwise. */
export function BatteryAsk({ trigger }: { trigger: boolean }) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);       // the system's question was opened; waiting for the person to come back
  const [stillLimited, setStillLimited] = useState(false);
  const latched = useRef(false);
  useScreenOpen('settings/devices-battery', () => setOpen(true)); // photo-only: `shoot` opens it by name
  useEffect(() => {
    if (!trigger || latched.current) return;
    latched.current = true;
    const m = bridge();
    if (!m?.batteryExemptionStatus || !m.batteryAskShown) return;
    let live = true;
    void Promise.all([m.batteryExemptionStatus(), m.batteryAskShown()]).then(([st, sh]) => { if (live && st.available && !st.on && !sh.shown) setOpen(true); },
      (cause) => console.warn("[mesh] couldn't check the battery setting:", cause instanceof Error ? cause.message : cause));
    return () => { live = false; };
  }, [trigger]);
  const markShown = useCallback(() => { void bridge()?.setBatteryAskShown?.(true); }, []);
  const allow = useCallback(() => {
    // either answer counts as asked
    markShown();
    setAsked(true);
    void bridge()?.batteryExemptionRequest?.().then((r) => { if (!r.ok) { setAsked(false); setStillLimited(true); } }, () => { setAsked(false); setStillLimited(true); });
  }, [markShown]);
  const later = useCallback(() => { markShown(); setOpen(false); }, [markShown]);
  // coming back from the system's question: ask again; on means done, anything else says so plainly
  useEffect(() => {
    if (!asked) return undefined;
    const onShow = (): void => {
      if (document.hidden) return;
      void bridge()?.batteryExemptionStatus?.().then((st) => { if (st.on) { setAsked(false); setOpen(false); } else { setAsked(false); setStillLimited(true); } },
        (cause) => console.warn("[mesh] couldn't read the battery setting:", cause instanceof Error ? cause.message : cause));
    };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, [asked]);
  return <BatteryAskCard open={open} stillLimited={stillLimited} onAllow={allow} onLater={later} onClose={() => { setOpen(false); setStillLimited(false); }} />;
}

/** The same choice as a row under the device lists, for after the popup was answered. Phones only: elsewhere the engine says it is not `available`. Android keeps the off switch in its own settings. */
export function PhoneBackgroundRow() {
  const [st, setSt] = useState<{ available: boolean; on: boolean } | null>(null);
  const [refused, setRefused] = useState(false);
  const read = useCallback(() => { void bridge()?.batteryExemptionStatus?.().then(setSt, (cause) => console.warn("[mesh] couldn't read the battery setting:", cause instanceof Error ? cause.message : cause)); }, []);
  useEffect(() => {
    read();
    const back = (): void => { if (!document.hidden) read(); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [read]);
  if (!st?.available) return null;
  const ask = (): void => { void bridge()?.batteryExemptionRequest?.().then((r) => setRefused(!r.ok), () => setRefused(true)); };
  return <SettingRow variant="item" title={B.title} description={refused && !st.on ? B.stillLimited : B.body} control={<Toggle enabled={st.on} disabled={st.on} label={B.title} onToggle={ask} />} />;
}
