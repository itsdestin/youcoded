// Tips after the tour, each at its moment: `triggerTip(id)` shows it if armed, unread, nothing
// else showing, at most ONE per sitting. An external store: triggers share no parent.
import { useSyncExternalStore } from 'react';
import { deviceNoun, getCapabilities } from '../../platform';
import { markTipSeen, setTipsArmed, tipSeen, tipsArmed } from './guide-state';

export interface GuideTip {
  id: string;
  text: string;
}

export const TIPS: readonly GuideTip[] = [
  { id: 'tags', text: 'Tag this session, or leave yourself a note. Both show under All sessions, so it is easy to find again.' },
  { id: 'notes', text: 'Before you close a session, a one-line note here is what you will read under All sessions next week.' },
  { id: 'projects', text: 'Working in the same folder a lot? Add it as a project and the assistant keeps its instructions, memories and conversations together.' },
  { id: 'resume', text: 'You have a session from earlier. Resume session picks it up where you left off, with everything it remembered.' },
  { id: 'local-models', text: 'Models can run on your own computer, free and private. Local models live under Settings, Assistant settings.' },
  { id: 'floater', text: 'The buddy can sit on your desktop while you work elsewhere and wave when a session needs you. Turn it on under Settings, Buddy floater.' },
  { id: 'themes', text: 'Themes change more than colours: the buddy, the wallpaper and the chat bubbles all come with one. Settings, Appearance.' },
  { id: 'help', text: 'Something went wrong? Report a bug sends the details to the maintainers, and the community at r/youcoded is a good place to ask.' },
];

let active: GuideTip | null = null;
let shownThisSitting = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function triggerTip(id: string): boolean {
  if (active || shownThisSitting || !tipsArmed() || tipSeen(id)) return false;
  // A phone cannot run local models or float a buddy.
  if ((id === 'local-models' && deviceNoun() === 'phone') || (id === 'floater' && !getCapabilities().buddy)) return false;
  const tip = TIPS.find((t) => t.id === id);
  if (!tip) return false;
  active = tip;
  shownThisSitting = true;
  emit();
  return true;
}

export function dismissTip(): void {
  if (!active) return;
  markTipSeen(active.id);
  active = null;
  emit();
}

/** Take a tip off screen because its moment passed, without marking it seen (it may still earn its turn). */
export function retractTip(id: string): void {
  if (active?.id !== id) return;
  active = null;
  emit();
}

export function stopAllTips(): void {
  if (active) markTipSeen(active.id);
  active = null;
  setTipsArmed(false);
  emit();
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export function useActiveTip(): GuideTip | null {
  return useSyncExternalStore(subscribe, () => active, () => null);
}

export function resetTipsForSitting(): void { active = null; shownThisSitting = false; emit(); }
