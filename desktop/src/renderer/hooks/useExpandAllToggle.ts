import { useEffect, useState } from 'react';

// Ctrl+O expand/collapse all: a module flag (read at mount by late cards, getInitialExpanded) plus DOM events for mounted
// ones (useExpandAllToggle). The flag holds until the next press.
type Mode = 'default' | 'expanded' | 'collapsed';
let currentMode: Mode = 'default';

const EXPAND_ALL_EVENT = 'ui:expand-tool-cards';
const COLLAPSE_ALL_EVENT = 'ui:collapse-tool-cards';

// What a person opened or closed, kept outside the component: rows scrolled far away, or in a chat left for a while, are
// unmounted (use-entry-folding.ts) and would otherwise come back as they started. Only clicked things are listed.
const cardChoices = new Map<string, boolean>(); // forgotten on Ctrl+O, which sets every card anew
const ownChoices = new Map<string, boolean>(); // for things Ctrl+O does not touch

/** Tests reuse tool ids; without this one test's click opens the next test's card (tests/setup-dom.ts). */
export function __resetRememberedOpenForTests(): void {
  cardChoices.clear(); ownChoices.clear();
}

// A useState initializer; before any press the caller's default wins.
export function getInitialExpanded(defaultOpen: boolean = false): boolean {
  if (currentMode === 'expanded') return true;
  if (currentMode === 'collapsed') return false;
  return defaultOpen;
}

// True once the shortcut was used: AgentView then skips its auto-collapse.
export function isExpandModeActive(): boolean {
  return currentMode !== 'default';
}

export function isInExpandAllMode(): boolean {
  return currentMode === 'expanded';
}

export function broadcastExpandAll(): void {
  currentMode = 'expanded';
  cardChoices.clear();
  window.dispatchEvent(new CustomEvent(EXPAND_ALL_EVENT));
}

export function broadcastCollapseAll(): void {
  currentMode = 'collapsed';
  cardChoices.clear();
  window.dispatchEvent(new CustomEvent(COLLAPSE_ALL_EVENT));
}

export function useExpandAllToggle(onExpand: () => void, onCollapse: () => void): void {
  useEffect(() => {
    const expand = () => onExpand();
    const collapse = () => onCollapse();
    window.addEventListener(EXPAND_ALL_EVENT, expand);
    window.addEventListener(COLLAPSE_ALL_EVENT, collapse);
    return () => {
      window.removeEventListener(EXPAND_ALL_EVENT, expand);
      window.removeEventListener(COLLAPSE_ALL_EVENT, collapse);
    };
  }, [onExpand, onCollapse]);
}

/** Open/closed for something Ctrl+O leaves alone, remembered across redraws. `id` must name it across chats. */
export function useRememberedOpen(id: string): [boolean, () => void] {
  const [open, setOpen] = useState(() => ownChoices.get(id) ?? false);
  return [open, () => { ownChoices.set(id, !open); setOpen(!open); }];
}

/** A chat card's open state: Ctrl+O sets it, a click is remembered, `forced` opens it whatever was chosen. The third
 *  answer opens or closes it without counting as the person's choice. */
export function useCardOpen(id: string, forced = false): [boolean, () => void, (open: boolean) => void] {
  const [open, setOpen] = useState(() => forced || (cardChoices.get(id) ?? getInitialExpanded()));
  useExpandAllToggle(() => setOpen(true), () => setOpen(false));
  return [open, () => { cardChoices.set(id, !open); setOpen(!open); }, setOpen];
}
