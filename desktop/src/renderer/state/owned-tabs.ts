// owned-tabs.ts — which tabs THIS window holds. WHY: a few jobs must run in exactly one window (the project-copy switch closes and reopens a tab; a second window that also ran it would fight the first). App keeps this current.
let owned = new Set<string>();
export function setOwnedTabs(ids: readonly string[]): void { owned = new Set(ids); }
export const ownsTab = (id: string): boolean => owned.has(id);
