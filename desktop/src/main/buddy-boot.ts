// The buddy at launch: saved position, KDE's work area, the window manager and the buddy:* channels.
import { app, BrowserWindow, screen, webContents } from 'electron';
import fs from 'fs';
import path from 'path';
import { IPC } from '../shared/types';
import { BuddyWindowManager } from './buddy-window-manager';
import { createBuddyTray } from './buddy-tray';
import { syncHelperOnLaunch } from './kwin-helper';
import { WorkAreaResolver } from './buddy-work-area';
import { createDebouncedJsonWriter } from './debounced-json-writer';
import { cachedBuddyHelperStatus, refreshBuddyHelperStatus, setBuddyHelperLostHandler } from './buddy-helper-status';
import { bindBuddy } from './ipc/buddy';
import type { WindowRegistry } from './window-registry';

export interface BuddyBootOptions {
  createBuddyWindow: (variant: 'mascot' | 'chat' | 'bar', at: { x: number; y: number; title?: string }) => BrowserWindow;
  registry: WindowRegistry;
  mainWindow: () => BrowserWindow | null;
  /** The window the buddy's "open in the app" actions go to. */
  survivingMainWindow: () => BrowserWindow | null;
  onWatchedSessionChanged: () => void;
}

interface BuddyPositionsFile {
  mascot?: { x: number; y: number };
  /** The edge he is docked to; a docked buddy is still docked after a restart. */
  dock?: 'left' | 'right' | 'top' | 'bottom';
  chatSize?: 'small' | 'large';
}

export async function startBuddy(o: BuddyBootOptions): Promise<BuddyWindowManager> {
  // Only the mascot's position is kept: the chat re-anchors to him. Unknown keys survive the round trip.
  const file = path.join(app.getPath('userData'), 'buddy-positions.json');
  let positions: BuddyPositionsFile = {};
  try { positions = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* benign: first launch, start at the default */ }
  const writer = createDebouncedJsonWriter({ file, getValue: () => positions }); // debounced: a drag saves on every move
  const save = (): void => writer.schedule();

  // Awaited before the buddy exists: on native Wayland a KDE script moves him, and scripts left by deleted profiles
  // fight over him. Both catches: the helper is optional and the channels below must still bind.
  await syncHelperOnLaunch().catch(() => { /* benign: an un-swept orphan is inert; launch matters more */ });
  // benign: no answer means no helper is needed
  const helperAtLaunch = await refreshBuddyHelperStatus().catch(
    () => ({ needed: false, supported: false, installed: false }) as const,
  );

  // On native Wayland Electron reports the whole screen, taskbar included, so KDE is asked. Elsewhere Electron is right.
  const buddyWorkArea = helperAtLaunch.needed ? new WorkAreaResolver() : null;
  void buddyWorkArea?.refresh(); // asked early: the first show() waits for the answer
  // Screens plugged, unplugged or turned: re-ask, then regroup his three windows (the desktop rescues them one by
  // one). Debounced: KDE fires metrics-changed three times when any window appears.
  let manager: BuddyWindowManager | null = null;
  let t: NodeJS.Timeout | null = null;
  const reresolveWorkArea = () => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      void (buddyWorkArea?.refresh() ?? Promise.resolve()).then(() => manager?.screenChanged());
    }, 250);
  };
  screen.on('display-metrics-changed', reresolveWorkArea);
  screen.on('display-added', reresolveWorkArea);
  screen.on('display-removed', reresolveWorkArea);

  const buddy = new BuddyWindowManager({
    // `title` positions the window on native-Wayland Linux (shared/buddy-caption.ts); undefined elsewhere.
    createBuddyWindow: (variant, { x, y, title }) => o.createBuddyWindow(variant, { x, y, title }),
    getPersistedPosition: (key) => positions[key] ?? null,
    setPersistedPosition: (key, pos) => { positions[key] = pos; save(); },
    getPersistedChatSize: () => positions.chatSize ?? null,
    setPersistedChatSize: (size) => { positions.chatSize = size; save(); },
    getPersistedDock: () => positions.dock ?? null,
    setPersistedDock: (edge) => {
      if (edge) positions.dock = edge;
      else delete positions.dock;
      save();
    },
    registry: o.registry,
    mainWindow: o.mainWindow,
    onWatchedSessionChanged: o.onWatchedSessionChanged,
    onStatusChanged: (status) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(IPC.BUDDY_STATUS_CHANGED, status);
      }
    },
    // The resolver, not a rectangle: show() places the mascot synchronously, so the manager waits for the lookup.
    workArea: buddyWorkArea ?? undefined,
    // Asked on every frame of a drag, so it reads the cached value and never makes a call.
    captionChannelLive: () => {
      const s = cachedBuddyHelperStatus();
      return s?.needed === true && s.installed === true;
    },
    createTray: (handlers) => createBuddyTray(path.join(__dirname, '../../assets'), handlers),
  });
  manager = buddy;
  // hide, not dismiss: a restart does not bring the helper back, so "Hidden until restart" would be false.
  setBuddyHelperLostHandler(() => buddy.hide());
  // The consent gate is enforced where the buddy is shown (ipc/buddy.ts), not in the settings screen.
  const ownerWindow = (sessionId: string): BrowserWindow | null => {
    const wid = o.registry.getOwner(sessionId);
    const contents = wid == null ? undefined : webContents.fromId(wid);
    return contents ? BrowserWindow.fromWebContents(contents) : null;
  };
  bindBuddy({ buddyManager: buddy, windowRegistry: o.registry, getMainWindow: o.survivingMainWindow, ownerWindow });
  return buddy;
}
