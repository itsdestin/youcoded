import * as fs from 'fs';
import { activeMeshUi } from '../../mesh/active';
import { readNote } from '../../mesh/files/missing-words';
import * as path from 'path';
import { z } from 'zod';
import { defineTool } from './registry';
import { sliceHead } from './truncate';
import { canonicalize, resolveP, shellCwdMissHint } from './guards';
import { deliverableImageMediaType, UNDELIVERABLE_IMAGE_EXTENSIONS, MAX_ATTACHMENT_BYTES } from '../image-support';
import { readPdfAsToolResult } from '../pdf-text';
import { officeKindFor, readOfficeText } from '../office-text';
import { IMAGE_LIMITS_DEFAULT } from '../capability-profile';
import type { ToolContext } from './types';
import { formatGb } from '../../../shared/format-bytes';
import { fingerprintFile, fingerprintFileInPieces, fingerprintOf } from './file-fingerprint';
import { formatBytes, formatMbWhole } from '../../../shared/format-bytes';

const BINARY_SNIFF_BYTES = 8000;

/** Why a local model was not shown a picture, and the one thing that fixes it (card #368). The settings row
 *  offers "Add vision (size)" only when the file is published and missing, so only then is it named. */
async function localVisionWhy(ctx: ToolContext): Promise<string> {
  // benign: without an answer the general sentence below is still true
  const vision = await ctx.localVision?.().catch(() => null);
  if (vision?.state === 'available') {
    const size = vision.bytes ? ` (${formatGb(vision.bytes)})` : '';
    return `this local model's vision file has not been added. The user can add it in Assistant settings → Local models with the "Add vision${size}" button on this model, then start a new chat.`;
  }
  if (vision?.state === 'ready') return 'this chat was started without vision, though the model\u2019s vision file is there now. The user can start a new chat to use it.';
  if (vision?.state === 'none') return 'this local model reads text only: no vision file was found for it. The user can switch to a model that sees images.';
  return `vision is not set up for this local model. The user can check Assistant settings → Local models ("Add vision" on the model, where offered).`;
}

// Read runs in the Electron MAIN process: an unbounded readFileSync can OOM the whole app.
// Refuse before reading.
export const MAX_READ_BYTES = 50 * 1024 * 1024; // 50 MB
/** Cap on the numbered text one Read returns, before the context-window scale. */
const MAX_CHARS = 50_000;
const MAX_LINE = 2000;
/** How many entries a Read on a folder lists. */
const DIR_LIST_LIMIT = 50;

// Error prefixes: "Read rejected:" = we will not read this file at all; "Read failed:" = a bad
// request against a file we would read.

/** Exported so the refusal is testable without a 50 MB fixture. */
export function readSizeError(sizeBytes: number, filePath: string): string | null {
  if (sizeBytes <= MAX_READ_BYTES) return null;
  const mb = formatMbWhole(sizeBytes).replace(' MB', ''); // 1000-based
  // A Word, Excel or PowerPoint file is a zip package: Grep and head/tail see nothing in it.
  if (officeKindFor(filePath)) {
    return `Read rejected: ${filePath}: file is ${mb} MB (limit 50 MB), too large to read. Ask the user for a smaller copy `
      + '(large pictures or videos are the usual cause), or for just the part that matters.';
  }
  // offset/limit cannot help once refused: point at tools that stream.
  return `Read rejected: ${filePath}: file is ${mb} MB (limit 50 MB). Use Grep to search it, or Bash head/tail to sample it.`;
}

/** Windows "Unicode" text starts with a UTF-16 byte-order mark; its zero bytes would read as binary below. */
function decodeUtf16(buf: Buffer): string | null {
  const little = buf[0] === 0xff && buf[1] === 0xfe;
  if (!little && !(buf[0] === 0xfe && buf[1] === 0xff)) return null;
  const body = buf.subarray(2, buf.length - (buf.length % 2));
  return (little ? body : Buffer.from(body).swap16()).toString('utf16le');
}

/** Latin-1, Windows-1252 and the like: decoding them as UTF-8 turns letters into replacement marks. */
function isUtf8(buf: Buffer): boolean {
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return true; }
  catch { return false; } // benign: the answer is "not UTF-8"
}

// A NUL byte in the first 8 KB is our binary heuristic — matches CC's refusal.
function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Numbered lines from `offset`, inside both the line and character limits, saying how to get the rest. */
function numberedSlice(all: string[], offset: number, limit: number, maxChars: number) {
  const slice = all.slice(offset - 1, offset - 1 + limit);
  // A char cap on top of the line cap, cut on a line boundary, saying where to resume.
  const numberedLines: string[] = [];
  let chars = 0;
  let charCapped = false;
  for (let i = 0; i < slice.length; i++) {
    const l = slice[i];
    const line = `${String(offset + i).padStart(6)}\t${l.length > MAX_LINE ? sliceHead(l, MAX_LINE) + '…[line truncated]' : l}`;
    const cost = line.length + (i > 0 ? 1 : 0); // +1 for the '\n' joining it on
    if (i > 0 && chars + cost > maxChars) { charCapped = true; break; }
    numberedLines.push(line);
    chars += cost;
  }
  const last = offset + numberedLines.length - 1;
  // Declared as bounds, like every tool's paging.
  const bounds = last < all.length
    ? {
      shown: numberedLines.length,
      total: all.length,
      unit: 'lines' as const,
      moreHint: charCapped
        ? `~${Math.round(maxChars / 1000)} KB cap reached at line ${last}; use offset=${last + 1} to continue`
        : `use offset=${last + 1} to continue`,
    }
    : undefined;
  return { text: numberedLines.join('\n'), last, bounds };
}

export const ReadTool = defineTool({
  name: 'Read',
  // The description states the per-call cap so a model can plan a paged read.
  description:
    'Read a TEXT file from the filesystem. Returns numbered lines. Use offset and limit for '
    + 'large files — output is capped at 2000 lines or ~50 KB, whichever comes first (less for a small context window). '
    + 'When you already know which part you need, read only that part with offset/limit. '
    + 'Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) return their text, with headings, cell references '
    + 'or slide numbers. Images and other binary files are refused. '
    + 'PDFs return their text layer page by page (pages="1-5", max 20 per call; offset/limit '
    + 'do not apply); scanned pages have no text and are reported.',
  // For small local models; a test caps it at 120 characters.
  shortDescription: 'Read a file by path, with optional line offset/limit. PDFs: pages="1-5". Word/Excel/PowerPoint: text.',
  // Only vision models are told Read handles images.
  descriptionFor: (caps) => caps.supportsVision
    ? 'Read a file from the filesystem. Text files return numbered lines; use offset and '
      + 'limit for large files — output is capped at 2000 lines or ~50 KB, whichever comes '
      + 'first (less for a small context window). When you already know which part you need, read only that part with '
      + 'offset/limit. Image files (png, jpg, gif, webp) are delivered to you as the actual '
      + 'picture alongside the result — Read is how you look at a screenshot or image the '
      + 'user mentions by path. '
      + 'Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) return their text, with headings, cell references or slide numbers. '
      + 'PDFs return their text layer page by page (pages="1-5", max 20 per call; offset/limit '
      + 'do not apply); scanned pages have no text and are reported — render those to PNG and Read them.'
    : undefined,
  // The same for the short description small models get.
  shortDescriptionFor: (caps) => caps.supportsVision
    ? 'Read a file by path (offset/limit).'
      + ' Images come back as the actual picture. PDFs: pages="1-5". Office files: text.'
    : undefined,
  inputSchema: z.object({
    file_path: z.string().describe('Absolute or workspace-relative path'),
    offset: z.number().int().min(1).optional().describe('1-based first line to read'),
    limit: z.number().int().min(1).optional().describe('Max lines to return'),
    pages: z.string().optional().describe('PDF only: page or range to return, e.g. "3" or "1-5" (max 20 per call)'),
  }).strict(), // .strict(): an unknown parameter is an error the model can fix, never silently dropped
  caps: { maxChars: 100_000, fitsWindow: true },
  // For when the pipeline cap fires on a result with no `bounds`.
  moreHint: 'use offset and limit to read a smaller slice of the file (for a PDF, a narrower pages range)',
  permissionSubject: (a) => a.file_path,
  async execute(args, ctx) {
    const abs = resolveP(args.file_path, ctx.cwd);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(abs); // off the main thread
    } catch (err: any) {
      // Bash may have `cd`-ed while Read resolves from the workspace root: suggest that path
      // only if it exists. Other stat errors fall through.
      if (err?.code === 'ENOENT') {
        const at = await activeMeshUi()?.missingAt(abs);
        const waiting = at?.rows.find((r) => r.path === at.rel);
        if (waiting) return { text: `Read failed: ${readNote(waiting)}`, isError: true };
        const hint = shellCwdMissHint(args.file_path, ctx, (p) => {
          try {
            return fs.statSync(p).isFile();
          } catch {
            return false;
          }
        });
        return { text: `Read failed: ${err.message}${hint}`, isError: true };
      }
      throw err;
    }
    // Say it is a folder and show entries, instead of a raw EISDIR.
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = (await fs.promises.readdir(abs, { withFileTypes: true }))
          .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
          .sort((a, b) => a.localeCompare(b));
      } catch {
        // Unreadable folder (permissions): the "is a folder" message still stands on its own.
      }
      const shown = names.slice(0, DIR_LIST_LIMIT);
      const head = `Read rejected: ${args.file_path} is a folder, not a file — use Glob to find files in it, or Bash \`ls\`.`;
      return {
        text: shown.length ? `${head}\n${shown.join('\n')}` : head,
        isError: true,
        bounds: names.length > shown.length
          ? { shown: shown.length, total: names.length, unit: 'files' as const, moreHint: 'use Glob or Bash ls to see the rest' }
          : undefined,
      };
    }
    const sizeErr = readSizeError(st.size, args.file_path);
    if (sizeErr) return { text: sizeErr, isError: true };
    // IMAGES: return the PATH; the driver builds the parts. Order: image-shaped → vision gate →
    // format/size → promise. Every refusal names the real reason. Runs BEFORE readFileSync.
    const imageMediaType = deliverableImageMediaType(args.file_path);
    const undeliverableExt = UNDELIVERABLE_IMAGE_EXTENSIONS.has(path.extname(args.file_path).toLowerCase());
    // Vision gate FIRST for any image-shaped file: otherwise a text-only model is told to
    // convert an SVG to a PNG it still cannot see.
    if ((imageMediaType || undeliverableExt) && !ctx.supportsVision) {
      const why = ctx.localEngine
        ? await localVisionWhy(ctx)
        : 'the current model cannot view images.';
      return { text: `Read rejected: ${args.file_path} is an image and ${why} Continue without it, or ask the user to describe it.`, isError: true };
    }
    if (imageMediaType) {
      if (st.size > MAX_ATTACHMENT_BYTES) {
        return { text: `Read rejected: ${args.file_path} is a ${formatBytes(st.size)} image (limit ${formatBytes(MAX_ATTACHMENT_BYTES, { trimZero: true })}).`, isError: true };
      }
      // Register the user's ORIGINAL path: read-before-write is about their file, not the cached copy.
      ctx.readRegistry.set(canonicalize(args.file_path, ctx.cwd), await fingerprintFile(abs));
      // Downscaled to this provider's limits BEFORE it is promised, so driver, transcript and
      // resume all see an accepted size. No service: promise the path.
      const prepared = ctx.services?.images ? await ctx.services.images.prepare(abs, ctx.imageLimits ?? IMAGE_LIMITS_DEFAULT) : null;
      // Pass the preparer's reason verbatim: never invent another cause.
      if (prepared?.kind === 'refused') return { text: `Read rejected: ${args.file_path} ${prepared.reason}`, isError: true };
      if (prepared?.kind === 'prepared') {
        const pct = Math.max(1, Math.round((100 * prepared.preparedWidth) / prepared.width));
        return {
          text: `Read image ${args.file_path} (${prepared.width}×${prepared.height} px, shown downscaled to ${prepared.preparedWidth}×${prepared.preparedHeight}, ${pct}% of original; small text may be unreadable — Read individual screenshots or crops for detail).`,
          images: [prepared.path],
          // Label with the original name, not the cache's hashed one.
          imageLabels: [path.basename(abs)],
        };
      }
      return { text: `Read image ${args.file_path} (${st.size < 1000 ? '1 KB' : formatBytes(st.size, { kbDecimals: 0 })}, ${imageMediaType}).`, images: [abs] };
    }
    if (undeliverableExt) {
      return { text: `Read rejected: ${args.file_path} is a ${path.extname(args.file_path).slice(1)} image — a format that cannot be delivered to the model. Convert it to PNG (e.g. Bash: magick in.svg out.png) and Read the copy.`, isError: true };
    }
    // PDFs before the NUL sniff (which would call them binary) and before readFileSync.
    // `offset`/`limit` are ignored: `pages` is the paging vocabulary.
    if (path.extname(args.file_path).toLowerCase() === '.pdf') {
      const r = await readPdfAsToolResult(abs, { displayPath: args.file_path, pages: args.pages, supportsVision: !!ctx.supportsVision,
        maxChars: Math.round(100_000 * (ctx.outputScale ?? 1)) });
      if (!r.isError) ctx.readRegistry.set(canonicalize(args.file_path, ctx.cwd), await fingerprintFile(abs));
      return r;
    }
    const offset = args.offset ?? 1;
    const limit = Math.min(args.limit ?? 2000, 2000);
    const maxChars = Math.round(MAX_CHARS * (ctx.outputScale ?? 1));
    // Office files are zip packages the NUL sniff would call binary. Deliberately no readRegistry stamp:
    // that would let Write save plain text over the document.
    const officeKind = officeKindFor(args.file_path);
    if (officeKind) {
      const doc = await readOfficeText(abs, officeKind, await fingerprintFile(abs), ctx.signal);
      if (!doc.ok) return { text: `Read failed: ${args.file_path} ${doc.message}`, isError: true };
      if (offset > doc.lines.length) {
        return { text: `Read failed: ${args.file_path}: offset ${offset} is past the end of its text (${doc.lines.length} lines).`, isError: true };
      }
      const page = numberedSlice(doc.lines, offset, limit, maxChars);
      return { text: page.text, bounds: page.bounds };
    }
    const canonical = canonicalize(args.file_path, ctx.cwd);
    const servedKey = `${canonical}|${offset}|${limit}`;
    const prior = ctx.servedReads?.get(servedKey);
    // Check for an unchanged repeat BEFORE loading the file: hashing in pieces avoids stalling
    // the main process. Bytes decide, not mtime.
    if (prior && prior.fingerprint.startsWith(`${st.size}:`)) {
      let current: string | null = null;
      try { current = await fingerprintFileInPieces(abs); } catch { /* fall through to the normal read and its error */ }
      if (current === prior.fingerprint) {
        ctx.readRegistry.set(canonical, current);
        const ago = ctx.toolCallIndex !== undefined ? ctx.toolCallIndex - prior.callIndex : undefined;
        const when = ago !== undefined ? `(${ago} call${ago === 1 ? '' : 's'} ago)` : '(earlier this session)';
        return {
          text: `Read ${args.file_path}: lines ${prior.from}–${prior.to} — `
            + `Unchanged since your earlier Read this session ${when} — the content you already have is current. `
            + 'Use a different offset/limit to see another part of the file.',
        };
      }
    }
    const buf = await fs.promises.readFile(abs);
    const utf16 = decodeUtf16(buf);
    if (utf16 === null && looksBinary(buf)) return { text: `Read rejected: ${args.file_path}: it is a binary file.`, isError: true };
    const raw = utf16 ?? buf.toString('utf8');
    // Said on the result, or the model rewrites the file and believes the marks are its real letters.
    const encodingNote = utf16 !== null ? '\n[This file is UTF-16. To change it, use a shell command that keeps that encoding.]'
      : isUtf8(buf) ? ''
      : '\n[This file is not UTF-8: each \ufffd stands for a byte that could not be read. To change it, use a shell command that keeps its bytes.]';
    const all = raw.split('\n');
    // Drop the phantom element after a trailing newline so line counts are honest.
    if (raw.endsWith('\n')) all.pop();
    const totalLines = all.length;
    if (offset > totalLines) {
      return { text: `Read failed: ${args.file_path}: offset ${offset} is past the end of the file (${totalLines} lines).`, isError: true };
    }
    // Stamp the read-before-edit gate from the SAME buffer that passed the checks.
    const fingerprint = fingerprintOf(buf);
    ctx.readRegistry.set(canonical, fingerprint);
    const page = numberedSlice(all, offset, limit, maxChars);
    ctx.servedReads?.set(servedKey, { mtimeMs: st.mtimeMs, fingerprint, callIndex: ctx.toolCallIndex ?? 0, from: offset, to: page.last });
    return { text: page.text + encodingNote, bounds: page.bounds };
  },
});
