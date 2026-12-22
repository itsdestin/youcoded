// RepairAsk.tsx — the window shown when the app opens on a phone that lost its Mesh key (design-2 S-2): "Pair again" or "Later".
// WHY once per app start (a module flag): Later must not nag on every Settings visit; the red box in Devices stays as the standing reminder.
// WHY Pair again goes straight into pairing (Destin's mark): it opens Devices already on the existing join screen.
import { useEffect, useState } from 'react';
import { Button, Dialog, OneJobCard, OneJobText } from '../ui';
import { useScreenOpen } from '../../shoot-mode';
import { requestOpenDevices } from './open-devices';
import { repairWords as R } from './mesh-words';

// WHY not on its own in the photo-only build: the practice 'repair' state also photographs the Devices panel, and this window opening over it at a
// random moment made that picture fail ("covered"). The window has its own screen, settings/devices-repair, opened by name.
declare const __SHOOT__: boolean;
let askedThisStart = false;

export function RepairAsk() {
  const [open, setOpen] = useState(false);
  useScreenOpen('settings/devices-repair', () => setOpen(true)); // photo-only: `shoot` opens it by name
  useEffect(() => {
    if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) return undefined;
    if (askedThisStart) return undefined;
    let live = true;
    void window.claude?.mesh?.state?.().then((s) => { if (live && s?.on && s.needsRepair && !askedThisStart) { askedThisStart = true; setOpen(true); } },
      (cause) => console.warn("[mesh] couldn't check whether this phone needs pairing again:", cause instanceof Error ? cause.message : cause));
    return () => { live = false; };
  }, []);
  const close = () => setOpen(false);
  return (
    <Dialog open={open} onClose={close} size="panel" title={R.popupTitle} screen="settings/devices-repair">
      <OneJobCard actions={<><Button variant="primary" onClick={() => { close(); requestOpenDevices(true); }}>{R.pairAgain}</Button><Button variant="secondary" onClick={close}>{R.later}</Button></>}>
        <OneJobText><p>{R.popupBody}</p></OneJobText>
      </OneJobCard>
    </Dialog>
  );
}
