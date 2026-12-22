// Separate so office-ipc.ts stays free of electron.
import { BrowserWindow, app, dialog, type WebContents } from 'electron';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import type { OfficeFile } from '../../shared/office-types';
import { pickFile } from './office-home';

/** The dialog confirmed only the name typed; if we add the extension, never silently replace. */
export function resolveCopyTarget(chosen: string, ext: string, exists: (p: string) => boolean): string | { refused: string } {
  if (path.extname(chosen).toLowerCase() === `.${ext}`) return chosen;
  const withExt = `${chosen}.${ext}`;
  if (exists(withExt)) return { refused: `A file named "${path.basename(withExt)}" already exists there. Choose another name.` };
  return withExt;
}

/** null when cancelled. */
export async function pickCopyTarget(sender: unknown, filePath: string): Promise<string | null | { refused: string }> {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const name = path.basename(filePath, path.extname(filePath));
  const win = BrowserWindow.fromWebContents(sender as WebContents);
  const opts = {
    defaultPath: path.join(app.getPath('documents'), `${name} (copy).${ext}`),
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    properties: ['showOverwriteConfirmation' as const, 'createDirectory' as const],
  };
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (r.canceled || !r.filePath) return null;
  // Content is translated to this kind, so the name must say so.
  return resolveCopyTarget(r.filePath, ext, existsSync);
}

export async function pickOfficeFile(sender: unknown): Promise<OfficeFile | null> {
  return pickFile(BrowserWindow.fromWebContents(sender as WebContents));
}

type FileFilter = { name: string; extensions: string[] };

/** From the frame: only well-formed entries reach the dialog. */
export function cleanFilters(raw: unknown): FileFilter[] {
  if (!Array.isArray(raw)) return [];
  const out: FileFilter[] = [];
  for (const f of raw.slice(0, 10)) {
    if (!f || typeof f !== 'object') continue;
    const { name, extensions } = f as { name?: unknown; extensions?: unknown };
    if (typeof name !== 'string' || !name || name.length > 60 || !Array.isArray(extensions)) continue;
    const exts = extensions.filter((e): e is string => typeof e === 'string' && /^(\*|[a-z0-9]{1,10})$/i.test(e)).slice(0, 30);
    if (exts.length) out.push({ name, extensions: exts });
  }
  return out;
}

/** null when cancelled. Main shows it so that only paths the person chose are ever granted (office-pictures.ts). */
export async function pickEditorFiles(sender: unknown, opts: { multiple: boolean; filters: unknown }): Promise<string[] | null> {
  const win = BrowserWindow.fromWebContents(sender as WebContents);
  const o = {
    properties: opts.multiple ? ['openFile' as const, 'multiSelections' as const] : ['openFile' as const],
    filters: cleanFilters(opts.filters),
  };
  const r = win ? await dialog.showOpenDialog(win, o) : await dialog.showOpenDialog(o);
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths;
}

/** null when cancelled or no format offered. Linux cannot report a chosen filter. */
export async function pickSaveTarget(sender: unknown, opts: { filters: unknown; folder: string; name: string; ext?: string }): Promise<string | null | { refused: string }> {
  const filters = cleanFilters(opts.filters);
  const exts = filters.flatMap((f) => f.extensions).filter((e) => e !== '*').map((e) => e.toLowerCase());
  if (!exts.length) return null;
  const win = BrowserWindow.fromWebContents(sender as WebContents);
  // Same format: suggest "(copy)", since Save As may not write over the open file.
  const stem = exts[0] === opts.ext ? `${opts.name} (copy)` : opts.name;
  const o = {
    defaultPath: path.join(opts.folder, `${stem}.${exts[0]}`),
    filters,
    properties: ['showOverwriteConfirmation' as const, 'createDirectory' as const],
  };
  const r = win ? await dialog.showSaveDialog(win, o) : await dialog.showSaveDialog(o);
  if (r.canceled || !r.filePath) return null;
  // A typed offered extension is kept; else the first is added (never silently replacing).
  if (exts.includes(path.extname(r.filePath).slice(1).toLowerCase())) return r.filePath;
  // Async: no blocking fs in main.
  const taken = await fsp.access(`${r.filePath}.${exts[0]}`).then(() => true, () => false);
  return resolveCopyTarget(r.filePath, exts[0], () => taken);
}
