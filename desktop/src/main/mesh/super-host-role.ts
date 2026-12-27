// "Is this computer the super-host right now?" as one small shared answer, so the parts that live outside the Mesh (the window-close rule, the tray,
// the start-at-login entry, the plugged-in keep-awake, the quiet 3 am update) can follow the role without reaching into the service.
// WHY a module of its own: the service writes the role (make / stop / the role moving to another device); main.ts must READ it synchronously inside
// the window-all-closed handler, so it cannot ask the service (async, and absent when the Mesh is off).
let on = false;
const listeners = new Set<(on: boolean) => void>();
export const superHostRoleOn = (): boolean => on;
/** Called by boot-hook.ts only: at start (from the saved setting), when the role is made or stopped, and false when the Mesh stops. */
export function setSuperHostRole(next: boolean): void {
  if (on === next) return;
  on = next;
  for (const l of [...listeners]) { try { l(next); } catch { /* benign: one follower failing must not stop the others hearing the change */ } }
}
export function onSuperHostRole(cb: (on: boolean) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

// For the quiet 3 am update: "is a chat being moved or taken over right now?" The service sets the probe while it runs; with the Mesh off the answer is no.
let moveProbe: (() => boolean) | null = null;
export function setMoveProbe(p: (() => boolean) | null): void { moveProbe = p; }
export const meshMoveInProgress = (): boolean => { try { return moveProbe?.() ?? false; } catch { return true; /* benign: when it cannot be asked, assume busy and wait */ } };
