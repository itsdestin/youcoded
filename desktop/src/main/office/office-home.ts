// Office start screen backend. No electron import at the top: office-ipc.ts imports this and its tests use fakes.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { OfficeFile, OfficeKind } from '../../shared/office-types';

const EXT: Record<OfficeKind, 'docx' | 'xlsx' | 'pptx'> = { document: 'docx', spreadsheet: 'xlsx', presentation: 'pptx' };
const KIND_OF: Record<string, OfficeKind> = { docx: 'document', xlsx: 'spreadsheet', pptx: 'presentation' };
const BLANK_NAME: Record<OfficeKind, string> = {
  document: 'Untitled document',
  spreadsheet: 'Untitled spreadsheet',
  presentation: 'Untitled presentation',
};

export function isOfficeKind(v: unknown): v is OfficeKind {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(EXT, v);
}

export function kindFor(name: string): OfficeKind | null {
  return KIND_OF[path.extname(name).slice(1).toLowerCase()] ?? null;
}

/** at = opened (Recent) or changed. */
export function describeFile(filePath: string, kind: OfficeKind, at: Date): OfficeFile {
  return { path: filePath, name: path.basename(filePath), kind, folder: path.basename(path.dirname(filePath)), at: at.toISOString() };
}

const MAX_DEPTH = 3;
const MAX_LISTED = 50;
/** The conversation folder can be home: stop early. Above MAX_LISTED so "newest" is judged over more. */
const MAX_FOUND = 200;
const MAX_DIRS = 2000;

/** Hidden files and editor lock files. */
const isLockOrHidden = (name: string) => name.startsWith('.') || name.startsWith('~$');

/** A sleeping network mount can take seconds: answer with what was found. */
const WALK_DEADLINE_MS = 1500;

interface WalkEntry { name: string; isDirectory(): boolean; isFile(): boolean }
/** Test seam. */
interface WalkFs {
  opendir(dir: string): Promise<AsyncIterable<WalkEntry>>;
  stat(p: string): Promise<{ mtime: Date }>;
}
const realFs: WalkFs = { opendir: (d) => fsp.opendir(d), stat: (p) => fsp.stat(p) };

export interface WalkOptions {
  maxDirs?: number;
  maxFound?: number;
  deadlineMs?: number;
  fs?: WalkFs;
  onReadDir?: (dir: string) => void;
}

/** done never rejects; found() is newest first, at most 50. */
export interface ProjectWalk {
  done: Promise<void>;
  found(): OfficeFile[];
  finished(): boolean;
  /** A cap left files out of found(). */
  capped(): boolean;
}

/** Skips node_modules and hidden folders. Never throws; answers by deadlineMs. */
export async function projectFiles(root: string, opts: WalkOptions = {}): Promise<OfficeFile[]> {
  return answerBy(startWalk(root, opts), opts.deadlineMs);
}

/** Separate from the walk: main keeps one hung walk for later requests. */
export async function answerBy(walk: ProjectWalk, deadlineMs = WALK_DEADLINE_MS): Promise<OfficeFile[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((r) => { timer = setTimeout(r, deadlineMs); });
  await Promise.race([walk.done, deadline]);
  clearTimeout(timer);
  return walk.found();
}

/** Bounded by caps, not time. */
export function startWalk(root: string, opts: WalkOptions = {}): ProjectWalk {
  const maxDirs = opts.maxDirs ?? MAX_DIRS;
  const maxFound = opts.maxFound ?? MAX_FOUND;
  const fs = opts.fs ?? realFs;
  const dated: Array<{ path: string; kind: OfficeKind; mtime: Date }> = [];
  let found = 0;
  let cut = false;
  let finished = false;

  const walk = async () => {
    // Breadth first: shallow files before any cap.
    let level: string[] = [root];
    let dirsRead = 0;
    for (let depth = 0; depth <= MAX_DEPTH && level.length; depth++) {
      const next: string[] = [];
      for (const dir of level) {
        if (dirsRead >= maxDirs || found >= maxFound) { cut = true; return; }
        dirsRead++;
        opts.onReadDir?.(dir);
        const files: Array<{ path: string; kind: OfficeKind }> = [];
        try {
          // opendir: a huge folder is read only until the cap.
          for await (const e of await fs.opendir(dir)) {
            if (found >= maxFound) { cut = true; break; }
            if (isLockOrHidden(e.name)) continue;
            // Dirent types, not stat: links are never followed.
            if (e.isDirectory()) {
              if (e.name !== 'node_modules') next.push(path.join(dir, e.name));
            } else if (e.isFile()) {
              const kind = kindFor(e.name);
              if (kind) { files.push({ path: path.join(dir, e.name), kind }); found++; }
            }
          }
        } catch {
        }
        await Promise.all(files.map(async (f) => {
          try {
            const { mtime } = await fs.stat(f.path);
            dated.push({ ...f, mtime });
          } catch { /* removed while the walk ran */ }
        }));
      }
      level = next;
    }
  };

  return {
    done: walk().catch(() => {}).then(() => { finished = true; }),
    finished: () => finished,
    capped: () => cut || dated.length > MAX_LISTED,
    found: () => [...dated]
      .sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
      .slice(0, MAX_LISTED)
      .map((f) => describeFile(f.path, f.kind, f.mtime)),
  };
}

export function blankName(kind: OfficeKind, n: number): string {
  return n === 1 ? `${BLANK_NAME[kind]}.${EXT[kind]}` : `${BLANK_NAME[kind]} ${n}.${EXT[kind]}`;
}

const MAX_NUMBER = 1000;

/** The add-on's blank workbook (0.1.45) names its only tab in Spanish. */
async function englishSheetName(bytes: Buffer): Promise<Buffer> {
  // Not a zip: copied as it is.
  if (bytes.subarray(0, 2).toString() !== 'PK') return bytes;
  // Loaded on use: not part of startup.
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(bytes);
  const workbook = await zip.file('xl/workbook.xml')?.async('string');
  if (!workbook?.includes('name="Hoja1"')) return bytes;
  zip.file('xl/workbook.xml', workbook.replace('name="Hoja1"', 'name="Sheet1"'));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Exclusive create ('wx'): never replaces, tries the next number. */
export async function createBlank(root: string, kind: OfficeKind, dir: string): Promise<OfficeFile> {
  const ext = EXT[kind];
  const template = await fsp.readFile(path.join(root, 'templates', `blank.${ext}`));
  const bytes = ext === 'xlsx' ? await englishSheetName(template) : template;
  for (let n = 1; n <= MAX_NUMBER; n++) {
    const target = path.join(dir, blankName(kind, n));
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(target, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      throw e;
    }
    // No half-written blank.
    try {
      await fh.writeFile(bytes);
      await fh.close();
    } catch (e) {
      await fh.close().catch(() => {});
      await fsp.unlink(target).catch(() => {});
      throw e;
    }
    return describeFile(target, kind, new Date());
  }
  throw new Error(`No free name for a new ${kind} in this folder`);
}

type ShowOpen = (win: unknown, opts: { title?: string; filters: Array<{ name: string; extensions: string[] }>; properties: Array<'openFile'> }) =>
  Promise<{ canceled: boolean; filePaths: string[] }>;

const showOpenDialog: ShowOpen = async (win, opts) => {
  const { dialog } = await import('electron');
  // Parented so it opens on top and modal.
  return win ? dialog.showOpenDialog(win as Electron.BaseWindow, opts) : dialog.showOpenDialog(opts);
};

/** null when cancelled. */
export async function pickFile(win: unknown, show: ShowOpen = showOpenDialog): Promise<OfficeFile | null> {
  const r = await show(win, {
    filters: [{ name: 'Office files', extensions: ['docx', 'xlsx', 'pptx'] }],
    properties: ['openFile'],
  });
  const chosen = r.canceled ? undefined : r.filePaths[0];
  if (!chosen) return null;
  // Some pickers let the filter be turned off.
  const kind = kindFor(chosen);
  if (!kind) return null;
  // Real path, so the tab and Recent agree.
  const real = await fsp.realpath(chosen).catch(() => chosen);
  return describeFile(real, kind, new Date());
}
