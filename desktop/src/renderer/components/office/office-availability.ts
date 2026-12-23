// Whether this app can run Office — asked of main once per app run.
// window.claude.office exists on every host, so only status().available says: true on a desktop
// with the add-on installed; remote and phone refuse the call, which reads as false. Every Office
// entry point waits for true. Asked once because the answer cannot change while the app runs and
// entry points render on every keystroke; a single failed check hides Office until restart.
import { useSyncExternalStore } from 'react';

let available = false;
let asked = false;
let phonePort: number | null = null;
/** TRIAL: fetch the editor for this file type into the phone's cache while its owner still reads. Once per type. */
const fetched = new Set<string>();
export function preloadPhoneEditor(file: string): void {
  const kind = /\.(xls|csv|ods)/i.test(file) ? 'cell' : /\.(pp|odp)/i.test(file) ? 'slide' : 'word';
  if (phonePort === null || fetched.has(kind)) return;
  fetched.add(kind);
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = `${window.location.protocol}//${window.location.hostname}:${phonePort}/yc-preload.html?${kind}`;
  document.body.appendChild(frame);
}
const listeners = new Set<() => void>();

function ask(): void {
  if (asked) return;
  asked = true;
  const office = window.claude?.office;
  if (!office) return;
  // null project: availability does not depend on one.
  office.status(null).then((s) => {
    if (s?.available !== true) return;
    available = true;
    phonePort = s.phonePort ?? null;
    listeners.forEach((l) => l());
  }, () => { /* refused (remote, phone) or failed: Office stays hidden */ });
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
