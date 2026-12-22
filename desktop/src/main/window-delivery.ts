// Which of the computer's windows get a push: all of them, the main ones, or a session's owner and watchers.
import { BrowserWindow, webContents } from 'electron';
import { rendererGeneration, sendToRenderer } from './renderer-recovery';
import type { WindowRegistry } from './window-registry';

// Ids here are webContents ids, never BrowserWindow ids: BrowserWindow.fromId answers null for them.
export function createWindowDelivery(mainWindow: BrowserWindow, windowRegistry?: WindowRegistry) {
  const toMainWindow = (channel: string, args: any[]) => {
    if (!mainWindow.isDestroyed()) sendToRenderer(mainWindow.webContents, channel, args);
  };
  /** A push with no known recipient goes to the leader window, else the first one. */
  const toLeader = (channel: string, args: any[]) => {
    const leader = windowRegistry?.getLeaderId();
    if (leader != null) sendToRenderer(webContents.fromId(leader), channel, args);
    else toMainWindow(channel, args);
  };

  const send = (channel: string, ...args: any[]) => {
    if (!windowRegistry) return toMainWindow(channel, args);
    for (const wid of windowRegistry.getWindowIds()) sendToRenderer(webContents.fromId(wid), channel, args);
  };

  // Ownership and watching are independent (a buddy watches without owning), so both are asked. `hold`: a window being
  // filled with this session (session-open.ts) keeps what it would receive until its answer is out.
  const sendForSession = (sessionId: string, channel: string, args: any[], hold?: (windowId: number, deliver: () => void) => boolean) => {
    const ids = windowRegistry?.resolveAudience(sessionId).windowIds ?? [];
    // Only when NO recipient is known (a session a phone created, not yet assigned). Known but closed windows drop it.
    if (ids.length === 0) return toLeader(channel, args);
    for (const wid of ids) {
      const generation = rendererGeneration(wid);
      // A delivery held for a page that has since been reloaded must not run in the new one.
      const deliver = () => { sendToRenderer(webContents.fromId(wid), channel, args, generation); };
      if (hold?.(wid, deliver)) continue;
      deliver();
    }
  };

  /** Every main window, not the buddy's. */
  const sendToAllMainWindows = (channel: string, ...args: any[]) => {
    const ids = windowRegistry?.getWindowIds() ?? [];
    if (ids.length === 0) return toLeader(channel, args);
    for (const wid of ids) {
      if (windowRegistry?.getKind(wid) !== 'main') continue;
      const wc = webContents.fromId(wid);
      if (wc && !wc.isDestroyed()) wc.send(channel, ...args);
    }
  };

  /** Every window there is, buddy included. */
  const broadcastToAllWindows = (channel: string, payload: any) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    }
  };

  return { send, sendForSession, sendToAllMainWindows, broadcastToAllWindows };
}
