// crash-diagnostics.ts — makes the ways YouCoded can die visible in the log.
//
// Puts otherwise-silent failures into desktop.log, whose redacted tail ships with Report-a-bug:
// native crashes (minidump), renderer, GPU and utility process death, and a hung window.
// Crash dumps NEVER leave the machine (uploadToServer false, no submitURL).

import { app, crashReporter, dialog, type BrowserWindow } from 'electron';
import fs from 'fs';
import path from 'path';
import { log } from './logger';

/**
 * Start crash capture and wire the process-death listeners.
 *
 * MUST be called before app.whenReady(): Crashpad has to be running before the
 * child processes it monitors are spawned, or their crashes go unrecorded.
 */
export function installCrashDiagnostics(): void {
  try {
    crashReporter.start({
      // No submitURL on purpose: Crashpad keeps every dump local.
      uploadToServer: false,
      // Keep the OS handler too, so macOS still writes its .ips report.
      ignoreSystemCrashHandler: false,
    });
  } catch (err) {
    // Never let diagnostics stop the app from starting.
    log('WARN', 'crash', 'crashReporter failed to start', { error: String(err) });
  }

  // wireDevLoadRecovery's handler is dev-only and records nothing.
  app.on('render-process-gone', (_event, _webContents, details) => {
    const level = details.reason === 'clean-exit' ? 'INFO' : 'ERROR';
    log(level, 'crash', 'renderer process gone', {
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });

  // GPU, utility and helper processes.
  app.on('child-process-gone', (_event, details) => {
    const level = details.reason === 'clean-exit' ? 'INFO' : 'ERROR';
    log(level, 'crash', 'child process gone', {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      name: details.name ?? details.serviceName ?? null,
    });
  });
}

/**
 * Log whether the previous run left a crash dump behind, so the next bug report shows the last
 * exit was not clean. Call once after the app is ready.
 */
export function reportPreviousCrashes(): void {
  let dir: string;
  try {
    dir = app.getPath('crashDumps');
  } catch {
    return;
  }
  let newest: { file: string; mtimeMs: number } | null = null;
  let count = 0;
  try {
    // Crashpad nests completed reports; walk one level rather than assuming a
    // layout, since it differs across platforms (pending/ vs completed/).
    const stack: string[] = [dir];
    while (stack.length) {
      const cur = stack.pop() as string;
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.name.endsWith('.dmp')) {
          count += 1;
          const { mtimeMs } = fs.statSync(full);
          if (!newest || mtimeMs > newest.mtimeMs) newest = { file: full, mtimeMs };
        }
      }
    }
  } catch {
    // No crashDumps directory yet is the normal, healthy case.
    return;
  }
  if (!newest) return;
  log('WARN', 'crash', 'crash dumps present from a previous run', {
    count,
    newest: newest.file,
    newestAt: new Date(newest.mtimeMs).toISOString(),
  });
}

/** Record that a window stopped responding, and for how long; nothing else logs a hang. */
export function wireWindowHangDiagnostics(win: BrowserWindow, label: string): { readonly unresponsive: boolean } {
  let hungSince: number | null = null;
  // A dead page cannot emit 'responsive'; its replacement is not hung.
  win.webContents?.on('render-process-gone', () => { hungSince = null; });

  win.on('unresponsive', () => {
    hungSince = Date.now();
    log('ERROR', 'crash', 'window stopped responding', { window: label });
  });

  win.on('responsive', () => {
    const ms = hungSince === null ? null : Date.now() - hungSince;
    hungSince = null;
    log('WARN', 'crash', 'window responded again', { window: label, hungForMs: ms });
  });

  // Closed while hung never fires 'responsive' (the shape of a force quit), so log it here.
  win.on('closed', () => {
    if (hungSince === null) return;
    log('ERROR', 'crash', 'window closed while still unresponsive', {
      window: label,
      hungForMs: Date.now() - hungSince,
    });
  });
  // Read by the window close gate and the quit watchdog.
  const hang = { get unresponsive() { return hungSince !== null; } };
  hangs.set(win, hang);
  return hang;
}

const hangs = new WeakMap<BrowserWindow, { readonly unresponsive: boolean }>();
/** Whether this window is hung right now (false for a window never wired). */
export function isUnresponsive(win: BrowserWindow): boolean {
  return hangs.get(win)?.unresponsive ?? false;
}

/** The hung-window part of the close gate's deps. */
export function hangDeps(win: BrowserWindow) {
  return {
    unresponsive: () => isUnresponsive(win),
    confirmCloseHung: () => askCloseHungWindow(win),
    destroy: () => win.destroy(),
  };
}

/**
 * The native "this window isn't responding" question, asked by the window close gate on a second
 * X while the page is hung. Native because the hung page cannot draw one.
 * Resolves true for Close anyway; Wait is the default and what Escape picks.
 */
async function askCloseHungWindow(win: BrowserWindow): Promise<boolean> {
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Close anyway', 'Wait'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: "This window isn't responding. Close it anyway?",
    detail: 'Changes not yet saved may be lost.',
  });
  return r.response === 0;
}
