// A launch that threw used to leave a running process with no window, or one with nothing behind it.
import { app, dialog } from 'electron';

export async function reportLaunchFailure(err: unknown, windowReady: boolean): Promise<void> {
  // Once the window is fully built the app is usable; the caller logs the failure.
  if (windowReady) return;
  await dialog.showMessageBox({
    type: 'error',
    message: "YouCoded couldn't start",
    detail: err instanceof Error ? err.message : String(err),
    buttons: ['Quit'],
  });
  app.exit(1); // not quit(): the quit handlers expect a finished launch
}
