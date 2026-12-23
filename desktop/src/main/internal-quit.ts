// Marks an app.quit() raised by our own code. A downloaded update is installed only on an UNmarked quit (menu
// Quit, Cmd+Q, last window closed). window-all-closed and "Discard and quit" stay unmarked on purpose.
// A separate module so update-service.ts need not import app-restart.ts and its Office stack.
let internalQuit = false;

export function internalAppQuit(quit: () => void): void {
  internalQuit = true;
  quit();
}

/** Read and clear. The quit gate calls this once per quit. */
export function takeInternalQuit(): boolean {
  const v = internalQuit;
  internalQuit = false;
  return v;
}
