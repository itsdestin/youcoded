// Print dialog for the document's PDF, plus the "Save as PDF" offer. Separate so office-ipc.ts stays free of electron.
import { BrowserWindow, dialog, type WebContents } from 'electron';

export type PrintOutcome = 'printed' | 'cancelled' | { failed: 'no-printer' | 'not-loaded' | 'other' };

/** Electron reports failures only as text. */
export function classifyPrintResult(ok: boolean, reason: string): PrintOutcome {
  if (ok) return 'printed';
  if (/cancel/i.test(reason)) return 'cancelled';
  if (/enumerate printers|default printer/i.test(reason)) return { failed: 'no-printer' };
  return { failed: 'other' };
}

const LOAD_LIMIT_MS = 20_000;

/**
 * Printing before the PDF viewer finishes prints a blank page. viewer.loadState_ is not a promised API; if it changes
 * we end in 'not-loaded' and offer a PDF.
 */
async function viewerState(win: BrowserWindow): Promise<'success' | 'failed' | null> {
  const frame = win.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith('chrome-extension://'));
  if (!frame) return null;
  const state = await frame
    .executeJavaScript("(() => { const v = window.viewer; return v && typeof v.loadState_ === 'string' ? v.loadState_ : null; })()")
    .catch(() => null);
  return state === 'success' || state === 'failed' ? state : null;
}

export async function printPdf(file: string): Promise<PrintOutcome> {
  // A hidden window for the PDF viewer. A persist: session is required: in-memory, the viewer never starts.
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 1000,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'persist:office-print', spellcheck: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  try {
    await win.loadFile(file);
    const until = Date.now() + LOAD_LIMIT_MS;
    let state = await viewerState(win);
    while (state === null && Date.now() < until && !win.isDestroyed()) {
      await new Promise((r) => setTimeout(r, 100));
      state = await viewerState(win);
    }
    if (state !== 'success') return { failed: 'not-loaded' };
    return await new Promise<PrintOutcome>((resolve) => {
      win.webContents.print({ silent: false, printBackground: true }, (ok, reason) => resolve(classifyPrintResult(ok, String(reason ?? ''))));
    });
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

export async function offerPdf(sender: unknown, message: string): Promise<boolean> {
  const win = BrowserWindow.fromWebContents(sender as WebContents);
  const opts = {
    type: 'info' as const,
    message,
    detail: 'You can save it as a PDF instead, and print that from another app or computer.',
    buttons: ['Save as PDF…', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response === 0;
}
