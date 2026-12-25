// The ONE place for "what kind of device is this screen?" (scattered checks disagreed and
// broke terminals). Four facts, read at CALL time (known only after the backend says hello):
//   phone app     inPhoneApp(), below
//   narrow window under 640px: hooks/use-narrow-viewport.ts
//   touch         utils/touch-input.ts prefersTouchInput()
//   local         platform.ts isRemoteMode()
// "Can this screen do X?" is shared/capabilities.ts; these are look-and-feel only.
import { getPlatform } from './platform';
import { prefersTouchInput } from './utils/touch-input';
import { NARROW_VIEWPORT_QUERY } from './hooks/use-narrow-viewport';

export function inPhoneApp(): boolean {
  return getPlatform() === 'android';
}

/** One pane at a time? Narrow window, and always the phone app (a foldable's inner screen is
*  wider than 640px). Pass useNarrowViewport() so it re-draws on resize. */
export function onePaneLayout(narrow: boolean): boolean {
  return narrow || inPhoneApp();
}

/** Finger-sized buttons and rows: a touch screen, or a narrow computer window. Read at draw
*  time, not subscribed. */
export function fingerSized(): boolean {
  // Not in a buddy window: always under 640px wide.
  if (typeof document !== 'undefined' && document.documentElement?.dataset?.mode?.startsWith('buddy')) return prefersTouchInput();
  if (prefersTouchInput()) return true;
  try { return typeof window !== 'undefined' && !!window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches; } catch { return false; }
}

/** Terminal view's phone layout (message box and key row under a look-only terminal): phone
*  app and touch browsers, not the computer app or a mouse browser (which can type into the
*  terminal). The handshake says which (platformAfterHandshake). */
export function phoneTerminalLayout(): boolean {
  const p = getPlatform();
  return p === 'android' || p === 'browser';
}

/** <html data-term-layout="phone|computer"> for the style sheets (data-platform is written
*  before a browser knows what it is). Called at load and after the handshake. */
export function markTerminalLayout(): void {
  if (typeof document === 'undefined' || !document.documentElement?.dataset) return;
  document.documentElement.dataset.termLayout = phoneTerminalLayout() ? 'phone' : 'computer';
}
markTerminalLayout();
