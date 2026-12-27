// Reading a settings file that may later be written back. Three outcomes must stay apart:
// missing (start empty), unreadable right now or JSON of an unknown shape, probably a newer
// app's (both throw, so the caller does not write over it), and damaged, meaning it does not
// parse (a private copy is kept, then the caller starts fresh).
import fs from 'fs';
import path from 'path';
import { noteStoreReset } from './synced-prefs/bus';

const KEEP_COPIES = 3;
let copySeq = 0; // two copies in the same millisecond still need two names

export interface SetAsideFile { file: string; copy: string }

const setAside: SetAsideFile[] = [];
// The computer's windows are one kind of screen and phones the other, so a phone that asks first
// cannot use up the notice the computer should show.
const told = { window: 0, remote: 0 };

/** The next damaged file this kind of screen has not been told about, or null. */
export function takeSetAsideFile(kind: 'window' | 'remote'): SetAsideFile | null {
  return setAside[told[kind]] ? setAside[told[kind]++] : null;
}

/** For a store that keeps its own copy of a damaged file: puts it in line for the notice. */
export function noteSetAside(file: string, copy: string): void {
  if (!setAside.some((s) => s.copy === copy)) setAside.push({ file, copy });
}

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export class StoreShapeError extends Error {
  constructor(file: string) {
    super(`${path.basename(file)} is in a format this version of YouCoded does not know, so it was left unchanged.`);
  }
}

/** Parse what was already read from `file` (null = no file). Undefined means "start empty"; a damaged
 *  file has been copied to `copyDir` (default: beside it) first, and a copy that cannot be made throws. */
export function parseStoreText<T = any>(file: string, raw: string | Buffer | null, isShape: (v: unknown) => boolean = isRecord, copyDir?: string): T | undefined {
  const text = raw === null ? '' : String(raw);
  if (text.trim() === '') return undefined;
  let value: unknown;
  try { value = JSON.parse(text); }
  catch {
    keepDamagedCopy(file, raw!, copyDir ?? path.dirname(file));
    return undefined;
  }
  if (!isShape(value)) throw new StoreShapeError(file);
  return value as T;
}

function startedEmpty(file: string): undefined { noteStoreReset(file); return undefined; }

function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === 'ENOENT'; }

export function readStoreFile<T = any>(file: string, isShape?: (v: unknown) => boolean): T | undefined {
  let raw: Buffer;
  try { raw = fs.readFileSync(file); } catch (e) { if (missing(e)) return startedEmpty(file); throw e; }
  return parseStoreText<T>(file, raw, isShape) ?? startedEmpty(file);
}

export async function readStoreFileAsync<T = any>(file: string, isShape?: (v: unknown) => boolean): Promise<T | undefined> {
  let raw: Buffer;
  try { raw = await fs.promises.readFile(file); } catch (e) { if (missing(e)) return startedEmpty(file); throw e; }
  return parseStoreText<T>(file, raw, isShape) ?? startedEmpty(file);
}

// Owner-only copies (some of these files hold keys), one per distinct content. The first is
// never pruned: it is the one most likely to hold the real data.
export function keepDamagedCopy(file: string, raw: string | Buffer, dir: string, opts: { quiet?: boolean } = {}): void {
  const prefix = `${path.basename(file)}.damaged-`;
  const bytes = Buffer.from(raw);
  fs.mkdirSync(dir, { recursive: true });
  const older = fs.readdirSync(dir).filter((n) => n.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let copy = older.map((n) => path.join(dir, n)).find((c) => fs.readFileSync(c).equals(bytes));
  if (!copy) {
    copy = path.join(dir, `${prefix}${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${copySeq++}`);
    fs.writeFileSync(copy, bytes, { mode: 0o600, flag: 'wx' });
    for (const n of older.slice(1, Math.max(1, older.length + 2 - KEEP_COPIES))) fs.rmSync(path.join(dir, n), { force: true });
  }
  // `quiet`: nothing has been replaced yet (the caller says so itself), so the "was reset" notice would be untrue.
  if (opts.quiet || setAside.some((s) => s.copy === copy)) return;
  noteSetAside(file, copy);
  console.warn(`[store-file] ${file} is damaged; a copy is kept at ${copy}`);
}
