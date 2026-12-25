// Can this device tell who is on? While it cannot (no connection, or the relay has not answered yet) no screen may say another device is off.
// WHY one store outside React: mesh-words' failure sentences are plain functions and must read the same answer as the screens.
import { useSyncExternalStore } from 'react';

let value = false;
let started = false;
const subscribers = new Set<() => void>();

function read(): void {
  void window.claude?.mesh?.state?.().then((s) => {
    const next = !!s?.on && !!s.noConnection;
    if (next === value) return;
    value = next;
    subscribers.forEach((cb) => cb());
  }, () => undefined /* benign: the last answer stands until the next notice */);
}

/** Asked on first use, then whenever main says something changed (a connection coming or going is one of those). */
function start(): void {
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (started || !mesh?.state) return;
  started = true;
  mesh.onNoticesChanged?.(read);
  read();
}

export function noConnectionNow(): boolean { start(); return value; }

export function useNoConnection(): boolean {
  return useSyncExternalStore((cb) => { start(); subscribers.add(cb); return () => { subscribers.delete(cb); }; }, () => value);
}
