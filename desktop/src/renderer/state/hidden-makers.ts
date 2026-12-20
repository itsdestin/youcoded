// hidden-makers.ts — the marketplace makers this person chose to hide, on this device.
//
// WHY (deck iphone-app-store Q-5 "with-report", Destin 2026-12-12): Apple asks every app that shows other people's
// content for a way to report it AND to block the person behind it. A maker hidden here drops out of the
// marketplace's lists (marketplace-context.tsx); what is already installed stays in the Library, because hiding a
// maker must never take away something the person chose to keep. Per device and without an account, so it works
// signed out. Makers are matched by their listed name, compared without case or outer spaces.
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
function current(): string[] { return (cache ??= read()); }

function write(next: string[]): void {
  cache = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* benign: the choice still holds until the app closes */ }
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

/** Is this listed author one of the hidden makers? `list` is what useHiddenMakers() returned. */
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

/** Tests only: forget the cached list so the next read sees a fresh localStorage. */
export function resetHiddenMakersForTests(): void { cache = null; }
