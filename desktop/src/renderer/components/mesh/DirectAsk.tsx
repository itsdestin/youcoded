// DirectAsk.tsx — the same-wifi network window, shown on its own the first time the engine says it is waiting for it (once there is a second device) (design-2 S-5; `direct.needsAsk`, Windows and Mac only).
// WHY: the setting starts ON, but nothing may listen on the network before the person has been told why their computer is about to ask. Continue lets listening start; Cancel also switches the setting OFF
// (the switch in Devices can turn it on later, and shows this window again). Closing with the X answers nothing, so it is asked again at the next start.
// WHY once per app start (a module flag): never over whatever the person is doing every time Devices is checked.
import { useEffect, useState } from 'react';
import { Dialog } from '../ui';
import { DirectAskBody } from './DevicesViews';
import { directWords } from './mesh-words';

let askedThisStart = false;

/** Test-only: forget that the window was shown this start. */
export function forgetDirectAsk(): void { askedThisStart = false; }

export function DirectAsk() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const mesh = window.claude?.mesh;
    let live = true;
    const check = (): void => {
      if (askedThisStart) return;
      void mesh?.state?.().then((s) => { if (live && s?.on && s.direct?.needsAsk && !askedThisStart) { askedThisStart = true; setOpen(true); } },
        (cause) => console.warn("[mesh] couldn't check the same-wifi window:", cause instanceof Error ? cause.message : cause));
    };
    check();
    // WHY asked again at each change: the engine waits for the answer only once there is a second device, so the window appears right after pairing
    const off = mesh?.onNoticesChanged?.(check);
    return () => { live = false; off?.(); };
  }, []);
  const answer = (keepOn: boolean) => {
    setOpen(false);
    const m = window.claude?.mesh;
    void (async () => {
      try {
        await m?.setDirectAskShown?.(true);
        if (!keepOn) await m?.directSet?.(false);
      } catch (cause) { console.warn("[mesh] couldn't save the answer to the same-wifi window:", cause instanceof Error ? cause.message : cause); }
    })();
  };
  return (
    <Dialog open={open} onClose={() => setOpen(false)} size="panel" title={directWords.askTitle} noScreen="the same window as settings/devices-direct-ask, shown by itself at app start">
      <DirectAskBody onContinue={() => answer(true)} onCancel={() => answer(false)} />
    </Dialog>
  );
}
