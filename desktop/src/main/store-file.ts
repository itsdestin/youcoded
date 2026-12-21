// Reading a settings file that may later be written back. Three outcomes must stay apart:
// missing (start empty), unreadable right now (throws, so the caller does not write over it)
// and damaged (a private copy is kept beside it, then the caller starts fresh).
import fs from 'fs';
import path from 'path';

const KEEP_COPIES = 3;
let copySeq = 0; // two copies in the same millisecond still need two names

export interface SetAsideFile { file: string; copy: string; at: string }

const setAside: SetAsideFile[] = [];
const listeners = new Set<(f: SetAsideFile) => void>();

/** The damaged files this process has found, oldest first. For a notice. @public */
export function setAsideFiles(): SetAsideFile[] { return [...setAside]; }

/** @public */
export function onFileSetAside(listener: (f: SetAsideFile) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Parse text already read from `file` (null = no file). Undefined means "start empty"; a damaged
 *  file has been copied aside first, and a copy that cannot be made throws. */
export function parseStoreText<T = any>(file: string, raw: string | null, isShape: (v: unknown) => boolean = isRecord): T | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  try {
    const value = JSON.parse(raw);
    if (isShape(value)) return value as T;
  } catch { /* benign: damaged, kept below */ }
  keepDamagedCopy(file);
  return undefined;
}

function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === 'ENOENT'; }

export function readStoreFile<T = any>(file: string, isShape?: (v: unknown) => boolean): T | undefined {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (missing(e)) return undefined; throw e; }
  return parseStoreText<T>(file, raw, isShape);
}

export async function readStoreFileAsync<T = any>(file: string, isShape?: (v: unknown) => boolean): Promise<T | undefined> {
  let raw: string;
  try { raw = await fs.promises.readFile(file, 'utf8'); } catch (e) { if (missing(e)) return undefined; throw e; }
  return parseStoreText<T>(file, raw, isShape);
}

// Owner-only copies (some of these files hold keys), one per distinct content.
function keepDamagedCopy(file: string): void {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.damaged-`;
  const bytes = fs.readFileSync(file);
  const older = fs.readdirSync(dir).filter((n) => n.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let copy = older.map((n) => path.join(dir, n)).find((c) => fs.readFileSync(c).equals(bytes));
  if (!copy) {
    copy = path.join(dir, `${prefix}${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${copySeq++}`);
    fs.writeFileSync(copy, bytes, { mode: 0o600, flag: 'wx' });
    for (const n of older.slice(0, Math.max(0, older.length + 1 - KEEP_COPIES))) fs.rmSync(path.join(dir, n), { force: true });
  }
  if (setAside.some((s) => s.copy === copy)) return;
  const entry = { file, copy, at: new Date().toISOString() };
  setAside.push(entry);
  console.warn(`[store-file] ${file} is damaged; a copy is kept at ${copy}`);
  for (const l of listeners) { try { l(entry); } catch { /* benign: a listener must not break a read */ } }
}
