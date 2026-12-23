import { useEffect } from 'react';

// Ctrl+O expand/collapse all: a module flag (read at mount by late cards, getInitialExpanded) plus DOM events for mounted
// ones (useExpandAllToggle). The flag holds until the next press.
type Mode = 'default' | 'expanded' | 'collapsed';
let currentMode: Mode = 'default';

const EXPAND_ALL_EVENT = 'ui:expand-tool-cards';
const COLLAPSE_ALL_EVENT = 'ui:collapse-tool-cards';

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
  window.dispatchEvent(new CustomEvent(EXPAND_ALL_EVENT));
}

export function broadcastCollapseAll(): void {
  currentMode = 'collapsed';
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
