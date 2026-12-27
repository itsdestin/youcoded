// buddy.ts — the buddy floater's channels (buddy:show / hide / toggle-chat / set-session / subscribe / unsubscribe /
// get-viewed-session / move-mascot / drag-ended / dismiss / get-status / open-main / capture-desktop) and the Linux/KDE
// helper's three (buddy:helper-status / install-helper / remove-helper). The computer's own windows only.
//
// All `desktopOnly`: the buddy has no Android or remote presence (a phone's shim refuses first). main.ts binds
// the window manager and registry, ipc-handlers.ts the helper.
import { bringForward } from '../live-window';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { screen, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/backend-contract';
import { log } from '../logger';
import { privateTempDirOrFresh } from '../private-temp-dir';
import { imageToPng } from '../png-encode';
import { nativeCaptureExclusionAvailable } from '../window-exclude-capture';
import { defineChannel, type MainChannelDef } from './channel-def';

/** The floater's window manager (BuddyWindowManager) as these channels use it. */
interface BuddyManagerLike {
  show(style?: 'floating' | 'tray'): void; hide(): void; toggleChat(): void; toggleChatSize(): void; dismiss(): void; dragEnded(): void; setMascotHit(over: boolean): void;
  setViewedSession(sessionId: string): void;
  getViewedSession(): string | null;
  moveMascotFromPointer(localDx: number, localDy: number): void;
  getStatus(): { dismissed: boolean; visible: boolean };
  captureWindows(): BrowserWindow[];
  chatWebContents(): { send(channel: string, ...args: unknown[]): void } | null | undefined;
}
interface BuddyDeps {
  buddyManager: BuddyManagerLike;
  /** Which windows are subscribed to a session's events (the buddy chat window follows a session without owning it). */
  windowRegistry: { subscribe(sessionId: string, windowId: number): void; unsubscribe(sessionId: string, windowId: number): void };
  getMainWindow(): BrowserWindow | null;
  /** The window a chat lives in, when one does (a torn-off chat is not in the main window). */
  ownerWindow?(sessionId: string): BrowserWindow | null;
  /** The Linux/KDE helper: what the settings popup and the consent gate read and change. */
  helper: {
    refresh(): Promise<{ needed: boolean; supported: boolean; installed: boolean; reason?: string; unanswered?: boolean }>;
    showRefusal(status: { needed: boolean; supported: boolean; installed: boolean; reason?: string } | null): string | null;
    install(): Promise<{ ok: boolean; error?: string }>;
    remove(): Promise<{ ok: boolean; error?: string }>;
  };
}
// Merged: main.ts and ipc-handlers.ts each bind their own half; a call before both answers "not ready".
const deps: Partial<BuddyDeps> = {};
export function bindBuddy(next: Partial<BuddyDeps>): void { Object.assign(deps, next); }
const manager = (): BuddyManagerLike => { if (!deps.buddyManager) throw new Error('buddy is not ready'); return deps.buddyManager; };
const helper = (): NonNullable<BuddyDeps['helper']> => { if (!deps.helper) throw new Error('buddy helper is not ready'); return deps.helper; };

// Screenshot of the mascot's display without the buddy windows: native capture exclusion where it exists, else
// opacity 0 for a moment (not hide(), which can strand frameless windows invisible; not setContentProtection,
// which paints them black on Windows). Captures sit in an owner-only folder and expire after an hour.
const BUDDY_CAPTURE_MAX_AGE_MS = 60 * 60 * 1000;
const buddyCaptureDir = path.join(os.tmpdir(), 'youcoded-buddy-captures');
async function sweepOldCaptures(dir: string): Promise<void> {
  try {
    const now = Date.now();
    for (const file of await fs.promises.readdir(dir)) {
      if (!file.startsWith('youcoded-buddy-capture-')) continue;
      try {
        const full = path.join(dir, file);
        if (now - (await fs.promises.stat(full)).mtimeMs > BUDDY_CAPTURE_MAX_AGE_MS) await fs.promises.unlink(full);
      } catch { /* benign: file vanished or is busy; the next capture retries */ }
    }
  } catch { /* benign: folder unreadable; sweeping is best-effort */ }
}

// Taken before the buddy chat was ever opened: handed over when it first asks which chat it shows.
let heldCapture: string | null = null;

// No path: the buddy chat says the screenshot failed (the bar that asked has nowhere to say it).
function captureFailed(): null {
  manager().chatWebContents()?.send(IPC.BUDDY_ATTACH_FILE, null);
  return null;
}

async function captureDesktop(): Promise<string | null> {
  const { desktopCapturer } = require('electron') as typeof import('electron');
  // Live windows only, mascot first when present.
  const liveBuddyWindows = manager().captureWindows();
  const mascotWin = liveBuddyWindows[0] ?? null;
  // The buddy's own display (primary if none), not all monitors in one strip.
  const targetDisplay = mascotWin
    ? screen.getDisplayMatching(mascotWin.getBounds())
    : screen.getPrimaryDisplay();

  // With native exclusion (set at window creation) no dip is needed.
  const needsOpacityFallback = !nativeCaptureExclusionAvailable();
  const buddyWindows = needsOpacityFallback ? liveBuddyWindows : [];

  try {
    if (needsOpacityFallback) {
      // One frame would do; 60 ms cushions slow machines.
      for (const w of buddyWindows) w.setOpacity(0);
      await new Promise<void>((r) => setTimeout(r, 60));
    }

    // display.size is in DIPs: scale to physical pixels for a full-res capture.
    const sf = targetDisplay.scaleFactor || 1;
    const thumbnailSize = {
      width: Math.round(targetDisplay.size.width * sf),
      height: Math.round(targetDisplay.size.height * sf),
    };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
    // Show again now, not only in `finally`: compressing and saving take a while.
    for (const w of buddyWindows) if (!w.isDestroyed()) w.setOpacity(1);
    // display_id is empty on some Linux setups, so fall back to the first screen source.
    const targetId = String(targetDisplay.id);
    const src = sources.find((s) => s.display_id === targetId) ?? sources[0];
    if (!src) return captureFailed();
    // Not toPNG(): it freezes every window for ~0.6 s on a 4K screen.
    const pngBuffer = await imageToPng(src.thumbnail);

    // InputBar previews the file and sends its path to the PTY.
    const tmpName = `youcoded-buddy-capture-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
    const captureDir = await privateTempDirOrFresh(buddyCaptureDir);
    await sweepOldCaptures(captureDir);
    const tmpPath = path.join(captureDir, tmpName);
    await fs.promises.writeFile(tmpPath, pngBuffer, { mode: 0o600 });

    // Only the buddy chat window auto-attaches it; never broadcast.
    const chat = manager().chatWebContents();
    if (chat) chat.send(IPC.BUDDY_ATTACH_FILE, tmpPath);
    else heldCapture = tmpPath;
    return tmpPath;
  } catch (err) {
    log('ERROR', 'Buddy', 'capture-desktop failed', { error: String(err) });
    return captureFailed();
  } finally {
    // Restore even on error (e.g. screen-recording permission denied), or the buddy stays invisible.
    for (const w of buddyWindows) {
      if (!w.isDestroyed()) w.setOpacity(1);
    }
  }
}

export const buddyChannels: MainChannelDef[] = [
  // Consent to the KDE helper is enforced HERE, not in settings: launch also shows the buddy from a saved
  // preference. Refuse on "a helper is needed", never on "this is Linux" (X11-backed KDE works without it), and
  // re-read each show, as the script can be switched off in KDE while we run.
  defineChannel({
    name: IPC.BUDDY_SHOW, kind: 'handle', desktopOnly: true,
    handler: async (request) => {
      const status = await helper().refresh();
      const refusal = helper().showRefusal(status);
      // `unanswered`: not a "no", so the caller keeps the saved preference and may ask again.
      if (refusal) return { ok: false, reason: refusal, ...(status.unanswered ? { unanswered: true } : {}) };
      // Renderer input: only known styles get through, else the current one stays.
      const style = request?.style;
      manager().show(style === 'tray' || style === 'floating' ? style : undefined);
      return { ok: true };
    },
  }),
  defineChannel({ name: IPC.BUDDY_HIDE, kind: 'handle', desktopOnly: true, handler: () => manager().hide() }),
  defineChannel({ name: IPC.BUDDY_TOGGLE_CHAT, kind: 'handle', desktopOnly: true, handler: () => manager().toggleChat() }),
  defineChannel({ name: IPC.BUDDY_SET_SESSION, kind: 'handle', desktopOnly: true, handler: ({ sessionId }) => { manager().setViewedSession(sessionId); } }),
  defineChannel({ name: IPC.BUDDY_TOGGLE_CHAT_SIZE, kind: 'handle', desktopOnly: true, handler: () => manager().toggleChatSize() }),
  defineChannel({
    name: IPC.BUDDY_GET_VIEWED_SESSION, kind: 'handle', desktopOnly: true,
    handler: () => {
      // Only the chat asks this, and it listens for pictures first.
      const chat = manager().chatWebContents();
      if (heldCapture && chat) { chat.send(IPC.BUDDY_ATTACH_FILE, heldCapture); heldCapture = null; }
      return manager().getViewedSession();
    },
  }),
  // One event per pointermove, so `on`. Not CSS app-region drag: on Windows the OS eats pointerup and click
  // never fires. Payload is window-local, since a renderer's screen coordinates are wrong on Wayland.
  defineChannel({ name: IPC.BUDDY_MOVE_MASCOT, kind: 'on', desktopOnly: true, handler: (target) => manager().moveMascotFromPointer(target.localDx, target.localDy) }),
  // Drag release: edge-snap detection against the window's final bounds.
  defineChannel({ name: IPC.BUDDY_DRAG_ENDED, kind: 'on', desktopOnly: true, handler: () => manager().dragEnded() }),
  // Is the pointer over the mascot's drawn body? Main toggles click-through on it.
  defineChannel({ name: IPC.BUDDY_MASCOT_HIT, kind: 'on', desktopOnly: true, handler: ({ over }) => manager().setMascotHit(over === true) }),
  defineChannel({ name: IPC.BUDDY_DISMISS, kind: 'handle', desktopOnly: true, handler: () => manager().dismiss() }),
  defineChannel({ name: IPC.BUDDY_GET_STATUS, kind: 'handle', desktopOnly: true, handler: () => manager().getStatus() }),
  // Restore + focus the main window, then ask it to switch to the buddy's viewed session so the user lands in the same
  // conversation.
  defineChannel({
    name: IPC.BUDDY_OPEN_MAIN, kind: 'handle', desktopOnly: true,
    handler: (request) => {
      const sid = manager().getViewedSession();
      // Resuming and providers are the main window's; anything about the viewed chat goes to where it lives.
      const own = !request?.resume && request?.show !== 'resume' && request?.show !== 'providers' && request?.show !== 'local-models' && sid ? deps.ownerWindow?.(sid) : null;
      const main = own && !own.isDestroyed() ? own : deps.getMainWindow?.();
      const win = main && !main.isDestroyed() ? main : null;
      if (!win) {
        if (request?.resume) throw new Error('Main window unavailable for handoff.');
        return;
      }
      bringForward(win);
      // A handoff goes through main's read/draft flow (focusing the old writer would skip the freshness check).
      if (typeof request?.resume === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(request.resume)) {
        const b = request.binding;
        const pick = typeof b?.providerId === 'string' && typeof b.modelId === 'string' ? { binding: { providerId: b.providerId, modelId: b.modelId } } : typeof request.model === 'string' ? { model: request.model } : {};
        win.webContents.send(IPC.UI_ACTION_RECEIVED, { type: '_BUDDY_RESUME', sessionId: request.resume, ...pick });
        return;
      }
      if (sid) win.webContents.send(IPC.SESSION_FOCUS_REQUEST, sid);
      // A buddy button whose screen only the main window has. Renderer input: only known screens get through.
      const show = request?.show;
      if (show === 'resume' || show === 'providers' || show === 'local-models' || show === 'model' || show === 'terminal' || show === 'specialists' || show === 'agents' || show === 'assistants') {
        const assistant = typeof request?.assistant === 'string' ? request.assistant : undefined;
        win.webContents.send(IPC.UI_ACTION_RECEIVED, { type: '_BUDDY_SHOW', show, keyBox: request?.keyBox === true, sessionId: sid, ...(assistant ? { assistant } : {}) });
      }
    },
  }),
  defineChannel({ name: IPC.BUDDY_CAPTURE_DESKTOP, kind: 'handle', desktopOnly: true, handler: () => captureDesktop() }),

  // ─── The Linux/KDE buddy helper ───
  // Always a live read: the user can turn the script off in KDE at any moment.
  defineChannel({ name: IPC.BUDDY_HELPER_STATUS, kind: 'handle', desktopOnly: true, handler: () => helper().refresh() }),
  defineChannel({
    name: IPC.BUDDY_INSTALL_HELPER, kind: 'handle', desktopOnly: true,
    handler: async () => {
      const res = await helper().install();
      // Refresh the cache the drag path reads, so the very next click works.
      if (res.ok) await helper().refresh();
      return res;
    },
  }),
  defineChannel({
    name: IPC.BUDDY_REMOVE_HELPER, kind: 'handle', desktopOnly: true,
    handler: async () => {
      const res = await helper().remove();
      // Likewise: the cache must know before the next show() that the buddy can no longer be moved.
      if (res.ok) await helper().refresh();
      return res;
    },
  }),
];
