// Send one event to every window: a change a phone makes must reach the computer's windows too. Its own file so a
// test can replace it (RemoteServer's `broadcastToWindows`).
import { BrowserWindow } from 'electron';

export function sendToAllWindows(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}
