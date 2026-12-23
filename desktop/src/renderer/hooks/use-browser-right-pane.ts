// The Browser panel's place in the chat's one right-side slot: opening one pane closes the others. A conversation's hidden
// browser opens its panel by itself the first time, unless another pane is in use. Reads boolean slices only.
import { useEffect, useRef } from 'react';
import { browserSupported, closeBrowserPane, openBrowserPane, useBrowserPaneOpen, useBrowserWantsPane } from '../state/browser-store';

export function useBrowserRightPane(
  sessionId: string | null,
  drawerOpen: boolean,
  gamePanelOpen: boolean,
  closeDrawer: () => void,
  toggleGamePanel: () => void,
): boolean {
  const open = useBrowserPaneOpen(sessionId) && browserSupported();
  // Each effect keys on the OTHER side only, so closing one never re-opens another.
  useEffect(() => {
    if (!open || !sessionId) return;
    if (drawerOpen) closeDrawer();
    if (gamePanelOpen) toggleGamePanel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if ((drawerOpen || gamePanelOpen) && sessionId) closeBrowserPane(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawerOpen, gamePanelOpen]);
  const wants = useBrowserWantsPane(sessionId);
  const autoOpened = useRef(new Set<string>());
  useEffect(() => {
    if (!wants || !sessionId || autoOpened.current.has(sessionId)) return;
    autoOpened.current.add(sessionId);
    if (!drawerOpen && !gamePanelOpen) openBrowserPane(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wants, sessionId]);
  return open;
}
