import { BrowserWindow } from 'electron';
import os from 'os';
import { log } from './logger';

/**
 * Hide the buddy windows from screen capture (and screen shares) while they stay visible. Windows:
 * SetWindowDisplayAffinity (not setContentProtection, which paints black there). macOS:
 * setContentProtection. Linux: no-op, callers dim instead.
 */

// Minimum build for WDA_EXCLUDEFROMCAPTURE; older Win10 silently ignores the flag.
const WIN10_MIN_BUILD_FOR_EXCLUDE = 19041;
const WDA_EXCLUDEFROMCAPTURE = 0x11;

let setWindowDisplayAffinity: ((hwnd: Buffer, flag: number) => number) | null = null;
let win32Probed = false;
let win32Available = false;

function probeWin32(): boolean {
  if (win32Probed) return win32Available;
  win32Probed = true;
  if (process.platform !== 'win32') return false;

  const build = parseInt((os.release().split('.')[2] || '0'), 10);
  if (!Number.isFinite(build) || build < WIN10_MIN_BUILD_FOR_EXCLUDE) {
    log('INFO', 'Capture', `WDA_EXCLUDEFROMCAPTURE unsupported on Win build ${build} (<${WIN10_MIN_BUILD_FOR_EXCLUDE})`);
    return false;
  }

  try {
    // Lazy require so non-Windows never loads koffi.
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    setWindowDisplayAffinity = user32.func(
      'int __stdcall SetWindowDisplayAffinity(void *hwnd, int dwAffinity)',
    );
    win32Available = true;
    return true;
  } catch (err) {
    log('WARN', 'Capture', 'koffi load failed; falling back to opacity dim', { error: String(err) });
    setWindowDisplayAffinity = null;
    return false;
  }
}

/** False means callers need the opacity-dim fallback. */
export function nativeCaptureExclusionAvailable(): boolean {
  if (process.platform === 'darwin') return true;
  if (process.platform === 'win32') return probeWin32();
  return false;
}

/** Safe during window construction; returns false where unsupported. */
export function excludeFromCapture(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false;

  if (process.platform === 'darwin') {
    try {
      win.setContentProtection(true);
      return true;
    } catch (err) {
      log('WARN', 'Capture', 'setContentProtection failed on darwin', { error: String(err) });
      return false;
    }
  }

  if (process.platform === 'win32') {
    if (!probeWin32() || !setWindowDisplayAffinity) return false;
    try {
      const hwnd = win.getNativeWindowHandle();
      setWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
      return true;
    } catch (err) {
      log('WARN', 'Capture', 'SetWindowDisplayAffinity failed', { error: String(err) });
      return false;
    }
  }

  return false;
}
