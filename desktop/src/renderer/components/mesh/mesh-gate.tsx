// The only part of the Mesh screens that is always loaded: two tiny gates that ask ONE cheap question and load the rest only on a yes.
//
// WHY (review F9, performance rule 2): users with the Mesh switched off must not load the QR library, the word list, the bug-report popup or any
// of the Devices screens, and must not pay for them on every render of the app. The answer is asked ONCE per session and remembered (a visiting browser's call is refused by the
// computer, which reads as "off" without a second trip). The screens themselves load lazily after a "yes".
import { lazy, memo, Suspense, useEffect, useState } from 'react';

let asked: Promise<boolean> | null = null;
/** Is the Mesh on? One call per session; any failure, refusal, missing bridge or empty answer is "off" (an answer with nothing in it must not throw: `s?.on`). */
function meshIsOn(): Promise<boolean> {
  if (!asked) {
    const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
    asked = mesh ? mesh.state().then((s) => s?.on === true, () => false) : Promise.resolve(false);
  }
  return asked;
}
/** Tests only: forget the remembered answer. */
export function forgetMeshAnswer(): void { asked = null; }

const Row = lazy(() => import('./DevicesFlow').then((m) => ({ default: m.MeshDevicesRow })));
const Notices = lazy(() => import('./DeviceNotices'));
const Offer = lazy(() => import('./DevicesFlow').then((m) => ({ default: m.MeshStaleOffer })));

function useOn(wanted: boolean): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void meshIsOn().then((v) => { if (live) setOn(v); });
    return () => { live = false; };
  }, [wanted]);
  return on;
}

/** The Settings row's place: draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshRowGate() {
  const on = useOn(true);
  return on ? <Suspense fallback={null}><Row /></Suspense> : null;
}

/** The 30-day popup's place. `active` = Settings is open: the popup is only ever shown there (review F13), never over whatever the person is doing at launch. */
export const MeshStaleGate = memo(function MeshStaleGate({ active }: { active: boolean }) {
  const on = useOn(active);
  return on ? <Suspense fallback={null}><Offer active={active} /></Suspense> : null;
});

/** Tells the person of devices added or removed by another of their devices, in the app's usual floating notice. Draws nothing, and loads nothing, unless the Mesh is on. */
export function MeshNoticeGate() {
  const on = useOn(true);
  return on ? <Suspense fallback={null}><Notices /></Suspense> : null;
}
