// Prints an HTML page to PDF bytes in a hidden window (MakeDocument). Kept apart so the tool stays free of electron.
import { app, BrowserWindow } from 'electron';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolServices } from '../harness/tools/types';
import { log } from '../logger';

const PRINT_LIMIT_MS = 60_000;
// Where paper is Letter; A4 everywhere else.
const LETTER_COUNTRIES = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'GT', 'CR', 'DO', 'PA', 'SV', 'PR']);

async function htmlToPdf(html: string, signal?: AbortSignal): Promise<Uint8Array> {
  // A file, not a data: address, which Chromium cuts off at 2 MB.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yc-pdf-'));
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, spellcheck: false },
  });
  const stop = () => { if (!win.isDestroyed()) win.destroy(); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const file = path.join(dir, 'page.html');
    await fs.writeFile(file, html);
    const gaveUp = new Promise<never>((_, reject) => {
      const fail = (why: string) => reject(new Error(why));
      timer = setTimeout(() => fail('making the PDF took too long'), PRINT_LIMIT_MS);
      signal?.addEventListener('abort', () => fail('stopped'), { once: true });
    });
    return await Promise.race([
      (async () => {
        await win.loadFile(file);
        return win.webContents.printToPDF({
          pageSize: LETTER_COUNTRIES.has(app.getLocaleCountryCode()) ? 'Letter' : 'A4',
          printBackground: true,
          margins: { top: 0.9, bottom: 0.9, left: 0.9, right: 0.9 },
        });
      })(),
      gaveUp,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    stop();
    void fs.rm(dir, { recursive: true, force: true }).catch((e) => log('WARN', 'MakeDocument', 'could not remove the print folder', { error: String(e) }));
  }
}

export function documentPrintService(): NonNullable<ToolServices['documents']> {
  return { htmlToPdf };
}
