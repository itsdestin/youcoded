import { type ChildProcess, execFile } from 'node:child_process';
import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { scrubAppOnlyEnv } from '../child-env';

// x2t format codes (AVS_OFFICESTUDIO_FILE_*).
export const FORMAT = {
  bin: 8192, docx: 65, xlsx: 257, pptx: 129,
  odt: 67, rtf: 68, txt: 69, odp: 131, ods: 259, csv: 260, pdf: 513,
} as const;

// The formats the editor's trimmed Download-as panel offers and x2t was verified to write.
const EXPORTS: Record<'docx' | 'xlsx' | 'pptx', readonly (keyof typeof FORMAT)[]> = {
  docx: ['docx', 'odt', 'rtf', 'txt', 'pdf'],
  xlsx: ['xlsx', 'ods', 'csv', 'pdf'],
  pptx: ['pptx', 'odp', 'pdf'],
};
const extOf = (p: string) => path.extname(p).slice(1).toLowerCase();

export function exportFormatFor(source: string, target: string): number | null {
  const kind = extOf(source);
  if (kind !== 'docx' && kind !== 'xlsx' && kind !== 'pptx') return null;
  const ext = extOf(target);
  return (EXPORTS[kind] as readonly string[]).includes(ext) ? FORMAT[ext as keyof typeof FORMAT] : null;
}

export function formatFor(filePath: string): number | null {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  // Not `ext in FORMAT`: 'bin' is a key but not a user document.
  if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx') return FORMAT[ext];
  return null;
}

// So quit can stop them.
const running = new Set<ChildProcess>();
/** Exported so a document's close waits as long. */
export const X2T_TIMEOUT_MS = 60_000;
const stoppedAtQuit = new WeakSet<ChildProcess>();

export function killRunningConverters(): number {
  const n = running.size;
  for (const child of running) {
    stoppedAtQuit.add(child);
    child.kill('SIGKILL');
  }
  return n;
}

export class X2tError extends Error {
  code: string | number;
  stderr: string;
  constructor(message: string, code: string | number, stderr: string) {
    super(message);
    this.name = 'X2tError';
    this.code = code;
    this.stderr = stderr;
  }
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// A "../" picture name in save data would make x2t read files outside the job and embed them. So each job runs in a
// deep private nest: chains up to CONTAIN_DEPTH land in empty folders, deeper ones are refused.
const CONTAIN_DEPTH = 40;
// +2 because in/media/ is two levels below the nest bottom.
const NEST = Array(CONTAIN_DEPTH + 2).fill('d').join(path.sep);

async function copyDirIfPresent(src: string, dst: string): Promise<boolean> {
  try {
    await fsp.cp(src, dst, { recursive: true });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** Hardlinks (copy if impossible): same filesystem, so no bytes spent. */
async function linkTree(src: string, dst: string): Promise<void> {
  await fsp.mkdir(dst, { recursive: true });
  for (const ent of await fsp.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) await linkTree(s, d);
    else
      await fsp.link(s, d).catch(async (e: NodeJS.ErrnoException) => {
        if (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'EMLINK' || e.code === 'EEXIST') await fsp.copyFile(s, d);
        else throw e;
      });
  }
}

// Slide themes, copied once per instance so each job can hardlink them.
const themeSource = new Map<string, Promise<string>>();
function instanceThemes(root: string, tempBase: string): Promise<string> {
  let p = themeSource.get(tempBase);
  if (!p) {
    p = (async () => {
      const dst = path.join(tempBase, '.themes');
      // A build without themes still gets an empty, contained folder.
      await copyDirIfPresent(path.join(root, 'editors', 'sdkjs', 'slide', 'themes'), dst);
      await fsp.mkdir(dst, { recursive: true });
      return dst;
    })();
    themeSource.set(tempBase, p);
    // A failure is not cached.
    p.catch(() => { if (themeSource.get(tempBase) === p) themeSource.delete(tempBase); });
  }
  return p;
}

/**
 * Longest run of ../ or ..\ in ASCII and UTF-16LE (picture names are UTF-16LE). Streamed: the file can be hundreds of
 * MB.
 */
async function maxTraversalDepth(file: string): Promise<number> {
  const units = [
    Buffer.from('../', 'latin1'),
    Buffer.from('..\\', 'latin1'),
    Buffer.from('../', 'utf16le'),
    Buffer.from('..\\', 'utf16le'),
  ];
  const st = units.map(() => ({ run: 0, nextAt: -1, lastAt: -1 }));
  const maxUnit = Math.max(...units.map((u) => u.length));
  let max = 0;
  let base = 0; // absolute offset of the current chunk's first byte (chunk only, not carry)
  let carry = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) {
    const c = chunk as Buffer;
    const buf = carry.length ? Buffer.concat([carry, c]) : c;
    const bufBase = base - carry.length; // absolute offset of buf[0]
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      const s = st[i];
      for (let from = 0; ; ) {
        const at = buf.indexOf(u, from);
        if (at < 0) break;
        from = at + u.length;
        const abs = bufBase + at;
        // Already counted in the carry overlap.
        if (abs <= s.lastAt) continue;
        s.run = abs === s.nextAt ? s.run + 1 : 1;
        s.nextAt = abs + u.length;
        s.lastAt = abs;
        if (s.run > max) max = s.run;
      }
    }
    // Carry so a unit split across chunks is found.
    const keep = Math.min(maxUnit - 1, buf.length);
    carry = keep ? Buffer.from(buf.subarray(buf.length - keep)) : Buffer.alloc(0);
    base += c.length;
  }
  return max;
}

// A web-address picture name would make x2t download it, bypassing our checks. It ignores proxy vars on Linux, so the
// real block is an empty network namespace; the vars are a backstop.
let netnsProbe: Promise<boolean> | undefined;
function netnsSupported(): Promise<boolean> {
  if (!netnsProbe) {
    netnsProbe = new Promise<boolean>((resolve) => {
      if (process.platform !== 'linux') return resolve(false);
      // Fails where the kernel forbids unprivileged namespaces.
      execFile('unshare', ['-rn', '--', 'true'], { timeout: 5_000 }, (err) => resolve(!err));
    });
  }
  return netnsProbe;
}

/** Exported so tests only assert containment where it holds (not macOS or Windows). */
export function networkContainmentAvailable(): Promise<boolean> {
  return netnsSupported();
}

/** The port is never listening. */
function applyNetworkEnv(env: NodeJS.ProcessEnv): void {
  const closed = 'http://127.0.0.1:9';
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy']) env[k] = closed;
  env.NO_PROXY = '';
  env.no_proxy = '';
}

/** One helper for translation and font list, so both report 'timeout' alike and are killed at quit. */
async function runX2t(bin: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<void> {
  // x2t's libraries are in its own folder (macOS uses rpath; Windows needs nothing).
  const env: NodeJS.ProcessEnv = scrubAppOnlyEnv({ ...process.env });
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = bin;
  if (process.platform === 'darwin') env.DYLD_LIBRARY_PATH = bin;
  applyNetworkEnv(env);
  const useNetns = await netnsSupported();
  return new Promise<void>((resolve, reject) => {
    // SIGKILL: a wedged x2t may ignore SIGTERM. Large maxBuffer: it is chatty. cwd inside the job keeps relative paths
    // contained.
    const opts = { cwd: cwd ?? bin, env, timeout: X2T_TIMEOUT_MS, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024 * 1024, signal };
    const exe = path.join(bin, process.platform === 'win32' ? 'x2t.exe' : 'x2t');
    // No -f, so the pid we hold is x2t's own.
    const cmd = useNetns ? 'unshare' : exe;
    const cmdArgs = useNetns ? ['-rn', '--', exe, ...args] : args;
    const child = execFile(cmd, cmdArgs, opts, (err, _stdout, stderr) => {
      running.delete(child);
      if (!err) return resolve();
      const e = err as NodeJS.ErrnoException & { signal?: string | null; killed?: boolean };
      // Only a real timeout may read as "took too long", so tell it from overflow and our kill at quit.
      let code: string | number;
      if (stoppedAtQuit.has(child) || signal?.aborted) code = 'stopped';
      else if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') code = e.code;
      else if (e.killed && e.signal === 'SIGKILL') code = 'timeout';
      else code = e.code ?? e.signal ?? 'unknown';
      reject(new X2tError(`x2t failed (${code})`, code, String(stderr ?? '')));
    });
    running.add(child);
  });
}

/**
 * Translate from → to; throws X2tError. x2t writes pictures to media/ beside the output and reads them from media/
 * beside the input.
 */
export async function convert(
  root: string, from: string, to: string, formatTo: number, tempBase: string,
  /** Aborting kills this translation only. */
  signal?: AbortSignal,
  extra: { allFontsPath?: string; params?: ExportParams } = {},
): Promise<void> {
  if (signal?.aborted) throw new X2tError('x2t failed (stopped)', 'stopped', '');
  const bin = path.join(root, 'converter');
  // A fresh job dir each time: reusing the open step's merged old drawing parts into a workbook. No mkdir of tempBase:
  // after quit's cleanup it must not be recreated.
  const job = await fsp.mkdtemp(path.join(tempBase, 'job-'));
  try {
    // Everything x2t sees lives under `work`, deep in the nest.
    const work = path.join(job, NEST, 'w');
    const inDir = path.join(work, 'in');
    const outDir = path.join(work, 'out');
    const tmpDir = path.join(work, 'tmp');
    await fsp.mkdir(inDir, { recursive: true });
    await fsp.mkdir(outDir, { recursive: true });
    await fsp.mkdir(tmpDir, { recursive: true });

    // A missing input becomes an X2tError.
    const inFile = path.join(inDir, path.basename(from));
    try {
      await fsp.copyFile(from, inFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new X2tError('x2t input not found', 'no-input', '');
      throw e;
    }
    // Only this session's media, beside the input.
    await copyDirIfPresent(path.join(path.dirname(from), 'media'), path.join(inDir, 'media'));

    // The nest has a fixed depth, so refuse longer chains; real documents have none.
    const depth = await maxTraversalDepth(inFile);
    if (depth > CONTAIN_DEPTH) throw new X2tError('x2t input would reach outside its folder', 'escape', '');

    const themeDir = path.join(work, 'themes');
    await linkTree(await instanceThemes(root, tempBase), themeDir);

    const outFile = path.join(outDir, path.basename(to));
    const params = path.join(work, 'params.xml');
    const xml =
      '<?xml version="1.0" encoding="utf-8"?><TaskQueueDataConvert>' +
      `<m_sFileFrom>${xmlEscape(inFile)}</m_sFileFrom>` +
      `<m_sFileTo>${xmlEscape(outFile)}</m_sFileTo>` +
      `<m_nFormatTo>${formatTo}</m_nFormatTo>` +
      `<m_sTempDir>${xmlEscape(tmpDir)}</m_sTempDir>` +
      `<m_sFontDir>${xmlEscape(path.join(bin, 'fonts'))}</m_sFontDir>` +
      `<m_sAllFontsPath>${xmlEscape(extra.allFontsPath ?? path.join(bin, 'AllFonts.js'))}</m_sAllFontsPath>` +
      // Standard-theme pictures are found only under m_sThemeDir; a contained copy.
      `<m_sThemeDir>${xmlEscape(themeDir)}</m_sThemeDir>` +
      paramsXml(extra.params) +
      '</TaskQueueDataConvert>';
    await fsp.writeFile(params, xml, 'utf8');
    await runX2t(bin, [params], signal, work);
    // An empty "success" would replace the user's file with nothing.
    const out = await fsp.stat(outFile).catch(() => null);
    if (!out || out.size === 0) throw new X2tError('x2t produced no output', 'no-output', '');
    await copyDirIfPresent(path.join(outDir, 'media'), path.join(path.dirname(to), 'media'));
    // Rename, or copy across devices.
    await fsp.rename(outFile, to).catch(async (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EXDEV') throw e;
      await fsp.copyFile(outFile, to);
    });
  } finally {
    await fsp.rm(job, { recursive: true, force: true }).catch(() => {});
  }
}

// x2t's PDF writer needs real font files; with the bundled list (bare names) pages are blank. x2t builds the list
// itself, once per run.
const fontData = new Map<string, Promise<string>>();

export function pdfFontData(root: string, tempBase: string): Promise<string> {
  let p = fontData.get(tempBase);
  if (!p) {
    p = makeFontData(root, tempBase);
    fontData.set(tempBase, p);
    // A failure is not cached.
    p.catch(() => { if (fontData.get(tempBase) === p) fontData.delete(tempBase); });
  }
  return p;
}

async function makeFontData(root: string, tempBase: string): Promise<string> {
  const bin = path.join(root, 'converter');
  const out = path.join(tempBase, 'fontdata');
  // Not recursive: never recreate a removed temp base.
  await fsp.mkdir(out).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
  await runX2t(bin, ['-create-allfonts', out, path.join(bin, 'fonts')]);
  const list = path.join(out, 'AllFonts.js');
  const st = await fsp.stat(list).catch(() => null);
  if (!st || st.size === 0) throw new X2tError('x2t made no font list', 'no-output', '');
  return list;
}

// From the editor frame: only well-formed values reach x2t's task file.
export interface ExportParams {
  /** Index into sdkjs's c_oAscEncodings (46 = UTF-8). */
  csvEncoding?: number;
  /** 1 tab, 2 semicolon, 3 colon, 4 comma, 5 space. */
  csvDelimiter?: number;
  /** "Other" delimiter, one character. */
  csvDelimiterChar?: string;
  /** m_sJsonParams: spreadsheet PDF print range, or a page list for print. */
  json?: string;
}
const MAX_ENCODING_INDEX = 52; // c_oAscEncodings runs 0..52 (52: EUC-JP)
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/** {} when nothing valid; malformed values are dropped. */
export function exportParams(formatTo: number, sourceExt: string, text: unknown, json: unknown): ExportParams {
  const out: ExportParams = {};
  if (formatTo === FORMAT.csv && text && typeof text === 'object') {
    const t = text as { codePage?: unknown; delimiter?: unknown; delimiterChar?: unknown };
    if (isInt(t.codePage, 0, MAX_ENCODING_INDEX)) out.csvEncoding = t.codePage;
    // A list ([2]), or for "Other" an empty list plus a character.
    const d = Array.isArray(t.delimiter) ? t.delimiter[0] : t.delimiter;
    if (isInt(d, 1, 5)) out.csvDelimiter = d;
    else if (typeof t.delimiterChar === 'string' && t.delimiterChar.length === 1 && !/["\r\n\0-\x1f]/.test(t.delimiterChar)) {
      out.csvDelimiterChar = t.delimiterChar;
    }
  }
  if (formatTo === FORMAT.pdf && sourceExt === 'xlsx' && typeof json === 'string' && json.length <= 4 * 1024 * 1024) {
    let raw: unknown;
    try { raw = JSON.parse(json); } catch { raw = null; }
    const j = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const adj = j.adjustOptions && typeof j.adjustOptions === 'object' ? (j.adjustOptions as Record<string, unknown>) : null;
    const layout = j.spreadsheetLayout && typeof j.spreadsheetLayout === 'object' ? (j.spreadsheetLayout as Record<string, unknown>) : null;
    const clean: { spreadsheetLayout?: { ignorePrintArea: boolean }; adjustOptions?: Record<string, unknown> } = {};
    if (layout && typeof layout.ignorePrintArea === 'boolean') clean.spreadsheetLayout = { ignorePrintArea: layout.ignorePrintArea };
    if (adj) {
      const a: Record<string, unknown> = {};
      // 0 active sheets, 1 workbook, 2 selection.
      if (isInt(adj.printType, 0, 2)) a.printType = adj.printType;
      if (isInt(adj.startPageIndex, 0, 100_000)) a.startPageIndex = adj.startPageIndex;
      if (isInt(adj.endPageIndex, 0, 100_000)) a.endPageIndex = adj.endPageIndex;
      if (Array.isArray(adj.activeSheetsArray) && adj.activeSheetsArray.length <= 1000 && adj.activeSheetsArray.every((n) => isInt(n, 0, 10_000))) {
        a.activeSheetsArray = adj.activeSheetsArray;
      }
      if (Object.keys(a).length) clean.adjustOptions = a;
    }
    // Without a print type sdkjs prints the whole workbook.
    if (clean.adjustOptions && 'printType' in clean.adjustOptions) out.json = JSON.stringify(clean);
  }
  return out;
}

// The print panel's page list ("1,4,6-8"); only this shape reaches x2t.
const PAGE_LIST = /^[1-9][0-9]{0,5}(-[1-9][0-9]{0,5})?(,[1-9][0-9]{0,5}(-[1-9][0-9]{0,5})?){0,99}$/;

/** {} = whole document. 'selection' is refused by the caller: the saved file has no selection. */
export function printParams(sourceExt: string, json: unknown): ExportParams | 'selection' {
  if (sourceExt === 'xlsx') {
    const p = exportParams(FORMAT.pdf, 'xlsx', undefined, json);
    if (p.json && (JSON.parse(p.json) as { adjustOptions?: { printType?: number } }).adjustOptions?.printType === 2) return 'selection';
    return p;
  }
  if (typeof json !== 'string' || json.length > 64 * 1024) return {};
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return {}; }
  const j = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const printOptions = j.printOptions && typeof j.printOptions === 'object' ? (j.printOptions as Record<string, unknown>) : null;
  if (printOptions?.selection) return 'selection';
  const native = j.nativeOptions && typeof j.nativeOptions === 'object' ? (j.nativeOptions as Record<string, unknown>) : null;
  const pages = typeof native?.pages === 'string' ? native.pages.replace(/\s+/g, '') : '';
  // x2t's PDF writer honours the page list; "all" needs no parameter.
  if (PAGE_LIST.test(pages)) return { json: JSON.stringify({ nativeOptions: { pages } }) };
  return {};
}

function paramsXml(p: ExportParams | undefined): string {
  if (!p) return '';
  let x = '';
  if (p.csvEncoding !== undefined) x += `<m_nCsvTxtEncoding>${p.csvEncoding}</m_nCsvTxtEncoding>`;
  if (p.csvDelimiter !== undefined) x += `<m_nCsvDelimiter>${p.csvDelimiter}</m_nCsvDelimiter>`;
  if (p.csvDelimiterChar !== undefined) x += `<m_nCsvDelimiterChar>${xmlEscape(p.csvDelimiterChar)}</m_nCsvDelimiterChar>`;
  if (p.json !== undefined) x += `<m_sJsonParams>${xmlEscape(p.json)}</m_sJsonParams>`;
  return x;
}
