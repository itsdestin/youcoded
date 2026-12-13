// RepairAsk.tsx — the window shown when the app opens on a phone that lost its Mesh key (design-2 S-2): "Pair again" or "Later".
// WHY once per app start (a module flag): Later must not nag on every Settings visit; the red box in Devices stays as the standing reminder.
// WHY Pair again opens Devices: that is where the existing pairing flow (and the red box's own Pair again) lives; nothing new is invented.
import { useEffect, useState } from 'react';
import { Button, Dialog, OneJobCard, OneJobText } from '../ui';
import { useScreenOpen } from '../../shoot-mode';
import { requestOpenDevices } from './open-devices';
import { repairWords as R } from './mesh-words';

let askedThisStart = false;

export function RepairAsk() {
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/devices-repair', () => setOpen(true)); // photo-only: `shoot` opens it by name
  useEffect(() => {
    if (askedThisStart) return undefined;
    let live = true;
    void window.claude?.mesh?.state?.().then((s) => { if (live && s?.on && s.needsRepair && !askedThisStart) { askedThisStart = true; setOpen(true); } },
      (cause) => console.warn("[mesh] couldn't check whether this phone needs pairing again:", cause instanceof Error ? cause.message : cause));
    return () => { live = false; };
  }, []);
  const close = () => setOpen(false);
  return (
    <Dialog open={open} onClose={close} size="panel" title={R.popupTitle} screen="settings/devices-repair">
      <OneJobCard actions={<><Button variant="primary" onClick={() => { close(); requestOpenDevices(); }}>{R.pairAgain}</Button><Button variant="secondary" onClick={close}>{R.later}</Button></>}>
        <OneJobText><p>{R.popupBody}</p></OneJobText>
      </OneJobCard>
    </Dialog>
  );
}
