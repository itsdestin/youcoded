// What an assistant is told about large files of a project that are not on this device (files/large.ts). The names come from the person's own devices; they are still cleaned, because one note travels on Claude Code's command line.
import path from 'path';
import type { LargeRow } from './large-fetch';

/** Where an assistant without the tool asks: one path per line, read by files/large-fetch.ts. Inside `.youcoded`, which never syncs. */
export const GET_FILE = '.youcoded/get-files';

export const sizeWords = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f"]/g, '?').slice(0, 200);
const list = (rows: LargeRow[]): string => rows.slice(0, 10).map((r) => `${clean(r.path)} (${sizeWords(r.size)})`).join(', ') + (rows.length > 10 ? `, and ${rows.length - 10} more` : '');

export function startNote(rows: LargeRow[]): string {
  return `${rows.length} file(s) of this project are not on this device yet: ${list(rows)}. They were not deleted; do not recreate or replace them. If you need one, add its path (relative to the project folder) as a line to ${GET_FILE}, then wait until the file appears.`;
}
export function readNote(row: LargeRow): string {
  return `${clean(row.path)} is part of this project (${sizeWords(row.size)}) but is not on this device yet. It was not deleted: do not recreate it. Fetch it with ProjectFiles (get: "${clean(row.path)}"), then read it.`;
}
/** `file` as a path relative to `root`, in the history's spelling; null when outside. */
export function within(root: string, file: string): string | null {
  const rel = path.relative(path.resolve(root), path.resolve(root, file));
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
}
