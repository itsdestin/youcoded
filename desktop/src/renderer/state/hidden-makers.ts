// Marketplace makers hidden on this device (Apple requires a way to block who posted
// content). Hidden makers leave the lists; what is installed stays in the Library. Matched by
// listed name, ignoring case and outer spaces; no account needed.
import { shareSetting, SHARED_SETTING_EVENT } from './shared-settings';
import { useSyncExternalStore } from 'react';

const KEY = 'youcoded-hidden-makers';
const listeners = new Set<() => void>();

function read(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  } catch { return []; }
}

let cache: string[] | null = null;
if (typeof window !== 'undefined') window.addEventListener(SHARED_SETTING_EVENT, (e) => {
  if ((e as CustomEvent).detail !== KEY) return;
  cache = null;
  for (const l of listeners) l();
});
function current(): string[] { return (cache ??= read()); }

function write(next: string[]): void {
  cache = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); shareSetting(KEY); } catch { /* benign: the choice still holds until the app closes */ }
  for (const l of listeners) l();
}

const norm = (name: string) => name.trim().toLowerCase();

export function hideMaker(name: string): void {
  if (!name.trim() || current().some((m) => norm(m) === norm(name))) return;
  write([...current(), name.trim()]);
}

export function showMaker(name: string): void {
  write(current().filter((m) => norm(m) !== norm(name)));
}

/** `list` is what useHiddenMakers() returned. */
export function isHiddenMaker(author: string | undefined, list: readonly string[]): boolean {
  if (!author || list.length === 0) return false;
  const a = norm(author);
  return list.some((m) => norm(m) === a);
}

export function useHiddenMakers(): string[] {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    current,
    current,
  );
}

export function resetHiddenMakersForTests(): void { cache = null; }
