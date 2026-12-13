// "Manage devices…" in the chat's device menu (watching deck 2, T-3) opens Settings → Devices. The chip is far from Settings, so, like "Manage models…", it asks by a window event
// (App opens the Settings drawer). Settings may not be drawn yet when the event goes out, so the request is also remembered here until the Devices row exists and takes it.
export const OPEN_DEVICES_EVENT = 'youcoded:open-devices';
let pending = false;
let pendingJoin = false;
/** `join`: open straight into the pairing flow (the "Pair again" window), not the list. */
export function requestOpenDevices(join = false): void { pending = true; pendingJoin = join; window.dispatchEvent(new CustomEvent(OPEN_DEVICES_EVENT)); }
/** True once for a request that has not been answered by a Devices row yet. */
export function takeOpenDevices(): boolean { const p = pending; pending = false; return p; }
/** True once if the request that opened Devices asked for the pairing flow. */
export function takeOpenJoin(): boolean { const j = pendingJoin; pendingJoin = false; return j; }
