// RepairAsk.tsx — the window for a device that must be paired again (a phone that lost its Mesh key, design-2 S-2; a device away over 90 days, mesh deck round 4): "Pair again" or "Later".
// WHY once per app start (a module flag): Later must not nag on every Settings visit; the red box in Devices stays as the standing reminder.
// WHY Pair again goes straight into pairing (Destin's mark): it opens Devices already on the existing join screen.
import { useEffect, useState } from 'react';
import { Button, Dialog, OneJobCard, OneJobText } from '../ui';
import { useScreenOpen } from '../../shoot-mode';
import { requestOpenDevices } from './open-devices';
import { followMeshState } from './mesh-state';
import { awayWords, repairWords as R } from './mesh-words';
import { deviceNoun } from '../../platform';

// WHY not on its own in the photo-only build: the practice 'repair' state also photographs the Devices panel, and this window opening over it at a
// random moment made that picture fail ("covered"). The window has its own screen, settings/devices-repair, opened by name.
declare const __SHOOT__: boolean;
let askedThisStart = false;


export function RepairAsk() {
  const [open, setOpen] = useState<null | 'key' | 'away'>(null);
  // photo-only: `shoot` opens each window by name
  useScreenOpen('settings/devices-repair', () => setOpen('key'));
  useScreenOpen('settings/devices-away', () => setOpen('away'));
  useEffect(() => {
    if (typeof __SHOOT__ !== 'undefined' && __SHOOT__) return undefined;
    return followMeshState((s) => {
      const why = !s?.on ? null : s.needsRepair ? 'key' : s.pairAgain === 'away' ? 'away' : null;
      if (why && !askedThisStart) { askedThisStart = true; setOpen(why); }
    }, (cause) => console.warn("[mesh] couldn't check whether this device needs pairing again:", cause instanceof Error ? cause.message : cause));
  }, []);
  const close = () => setOpen(null);
  const away = open === 'away';
  return (
    <Dialog open={open !== null} onClose={close} size="panel" title={away ? awayWords.title(deviceNoun()) : R.popupTitle} screen={away ? 'settings/devices-away' : 'settings/devices-repair'}>
      <OneJobCard actions={<><Button variant="primary" onClick={() => { close(); requestOpenDevices(true); }}>{R.pairAgain}</Button><Button variant="secondary" onClick={close}>{R.later}</Button></>}>
        <OneJobText><p>{away ? awayWords.body(deviceNoun()) : R.popupBody}</p></OneJobText>
      </OneJobCard>
    </Dialog>
  );
}
