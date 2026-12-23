// Clean-up for the remote-browser files that run in jsdom (anchors, window events, React): jsdom's window already has a
// document and event bus, so these files must not use closePage() from ./remote-browser-rig (it deletes those globals).
// Call once at file top, next to isolateGlobals().
import { afterEach, vi } from 'vitest';

export function closeJsdomPage() {
  // WHY saved at call time: openPage() swaps window.location for a plain object; the next test needs jsdom's own back.
  const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(window, 'location', realLocation);
    delete (globalThis as any).WebSocket;
    delete (globalThis as any).YouCodedHost;
    delete (window as any).claude;
  });
}
