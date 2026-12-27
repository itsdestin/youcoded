// The person's own named lists, shared by the detail page and the Library.
import { useEffect, useSyncExternalStore } from 'react';
import { announceFailed } from '../utils/announce';
import { onSettingsArrived } from './settings-arrived';

export type Lists = Record<string, string[]>;
// null = not read yet, or this computer cannot keep lists: the controls stay away.
let lists: Lists | null = null;
const listeners = new Set<() => void>();
const publish = (next: unknown) => {
  if (!next || typeof next !== 'object') return;
  lists = next as Lists;
  for (const l of listeners) l();
};

async function load(): Promise<void> {
  try { publish(await window.claude?.skills?.getLists?.()); }
  catch (e) { console.warn('[marketplace] lists failed to load:', e); }
}

export async function setList(name: string, ids: string[] | null): Promise<void> {
  try { publish(await window.claude.skills.setList(name, ids)); }
  catch (e) { announceFailed('change your lists', e); }
}

export function useLists(): Lists | null {
  useEffect(() => { void load(); return onSettingsArrived(['ownLists'], () => { void load(); }); }, []);
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => lists);
}

export function resetListsForTests(): void { lists = null; }
