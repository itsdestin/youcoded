// The automations drafted in chats, kept so closing the check popup loses nothing: the chat's button reopens
// them. Nothing here is saved as an automation; only Turn on does that.
import { useSyncExternalStore } from 'react';
import type { AutomationSummary } from '../../../shared/automation-types';

const KEY = 'youcoded:automation-drafts';
const KEPT = 30;

type Drafts = Record<string, AutomationSummary>;
export type DraftAsk = { kind: 'check'; draft: AutomationSummary } | { kind: 'open'; jobId: string };

let host: ((ask: DraftAsk) => void) | null = null;
let version = 0;
const subs = new Set<() => void>();
const changed = () => { version++; for (const s of [...subs]) s(); };

function read(): Drafts {
  try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Drafts; }
  catch { return {}; } // benign: unreadable saved drafts only means no button to reopen one
}

export function rememberDraft(draft: AutomationSummary): void {
  const all = read();
  const isNew = !all[draft.id];
  all[draft.id] = draft;
  const kept = Object.fromEntries(Object.entries(all).slice(-KEPT));
  try { localStorage.setItem(KEY, JSON.stringify(kept)); }
  catch { return; } // benign: full storage; the popup still holds the draft while it is open
  if (isNew) changed();
}

/** The check popup offers itself here. A window without it (the buddy's) offers no buttons. */
export function hostDrafts(fn: (ask: DraftAsk) => void): () => void {
  host = fn;
  changed();
  return () => { if (host === fn) { host = null; changed(); } };
}
export const askDraftHost = (ask: DraftAsk): void => host?.(ask);
export const storedDraft = (id: string): AutomationSummary | undefined => read()[id];

/** Whether the popup is here, and whether this draft is held. */
export function useChatDraft(id: string): { hosted: boolean; held: boolean } {
  useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => version, () => version);
  return { hosted: !!host, held: !!storedDraft(id) };
}
