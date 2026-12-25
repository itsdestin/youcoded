// Whether this app can run Office, asked of main once per app run: the answer cannot change while a desktop app runs, and
// entry points render on every keystroke. A phone asks again each time it is pointed at another computer.
// window.claude.office exists on every host, so only status().available says. Every Office entry point waits for true.
import { useSyncExternalStore } from 'react';
import { isRemoteMode, onConnectionModeChange } from '../../platform';

let available = false;
let asked = false;
let editorOrigin: string | null = null;
/** Phone: fetch the editor for this file type into its cache while its owner still reads. Once per type. */
const fetched = new Set<string>();
export function preloadPhoneEditor(file: string): void {
  const kind = /\.(xls|csv|ods)/i.test(file) ? 'cell' : /\.(pp|odp)/i.test(file) ? 'slide' : 'word';
  if (editorOrigin === null || fetched.has(kind)) return;
  fetched.add(kind);
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = `${editorOrigin}/yc-preload.html?${kind}`;
  document.body.appendChild(frame);
}
const listeners = new Set<() => void>();
let round = 0;
onConnectionModeChange(() => {
  round += 1;
  available = false; asked = false; editorOrigin = null; fetched.clear();
  if (listeners.size > 0) ask();
  listeners.forEach((l) => l());
});

function ask(): void {
  if (asked) return;
  asked = true;
  const office = window.claude?.office;
  if (!office) return;
  const mine = ++round;
  // null project: availability does not depend on one.
  office.status(null).then((s) => {
    if (s?.available !== true || mine !== round) return;
    available = true;
    editorOrigin = s.editorOrigin ?? null;
    listeners.forEach((l) => l());
  }, () => { /* benign: refused (a phone's own files) or failed, so Office stays hidden */ });
}

function subscribe(l: () => void) {
  listeners.add(l);
  ask();
  return () => { listeners.delete(l); };
}

/** Re-renders when the answer arrives; false until then. */
export function useOfficeAvailable(): boolean {
  return useSyncExternalStore(subscribe, () => available, () => available);
}

/** The Office page, versions and the rest that only this computer's own window can do; a paired phone edits files only. */
export function useOfficeHere(): boolean {
  return useOfficeAvailable() && !isRemoteMode();
}

/** The answer so far, for code outside a render's hooks (the file panels' header action).
 *  Starts the question if nobody has asked yet. */
export function officeAvailableNow(): boolean {
  ask();
  return available;
}

/** Tests only: forget the answer so the next caller asks again. */
export function resetOfficeAvailabilityForTests(): void {
  available = false;
  asked = false;
}
