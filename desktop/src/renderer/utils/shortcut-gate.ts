// Blocks keyboard shortcuts behind a full-screen page view: ONE capture listener, registered
// at import (stopImmediatePropagation only reaches later listeners), so no shortcut needs its
// own clause. Still through: Escape, typing in fields, zoom, and browser defaults.
import { isTypingTarget } from './is-typing-target';

let blocked = false;

export function setGlobalShortcutsBlocked(next: boolean): void {
  blocked = next;
}

/** A full-screen page is up: the window's shortcuts are off. */
export function globalShortcutsBlocked(): boolean {
  return blocked;
}

const ZOOM_KEYS = new Set(['=', '+', '-', '_', '0']);

/** Exported for the test. */
export function shortcutGateHandler(e: KeyboardEvent): void {
  if (!blocked) return;
  if (e.key === 'Escape') return;
  if ((e.ctrlKey || e.metaKey) && ZOOM_KEYS.has(e.key)) return;
  if (isTypingTarget(e.target as Element | null)) return;
  e.stopImmediatePropagation();
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', shortcutGateHandler, true);
}
