// MakeDocument: a real .xlsx, .docx or .pdf from structured content. Judged and remembered exactly as Write
// (shared/edit-grants.ts permissionToolName). Attached only where the host can print a PDF (the computer).
import { tmpStem } from '../../atomic-write';
import { renameReplacing } from '../../artifacts/cas-write';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { log } from '../../logger';
import { defineTool } from './registry';
import { canonicalize, resolveP, toPosix } from './guards';
import { fingerprintOf } from './file-fingerprint';
import { withPathLock } from './path-lock';
import { buildDocx, buildPrintHtml, buildXlsx, DocumentContentError } from './document-builders';
import type { NativeTool, ToolContext, ToolResultPayload } from './types';

const CELL = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const INPUT = z.object({
  file_path: z.string().describe('Where to save it, ending in .xlsx, .docx or .pdf. A plain name saves in the working folder.'),
  sheets: z.array(z.object({
    name: z.string().describe('Sheet tab name, up to 31 characters.'),
    columns: z.array(z.object({
      header: z.string().optional(),
      format: z.string().optional().describe('text, integer, number, currency (dollars), percent (0.25 shows 25%), date (cells as YYYY-MM-DD), or an Excel number format code.'),
      width: z.number().positive().max(200).optional(),
    }).strict()).optional().describe('One per column, left to right. Headers become a bold, frozen first row.'),
    rows: z.array(z.array(CELL)).describe('Data rows below the header. A string starting with "=" is a formula, e.g. "=SUM(B2:B9)"; with headers, the first data row is row 2.'),
  }).strict()).min(1).optional().describe('For .xlsx only.'),
  blocks: z.array(z.object({
    type: z.enum(['heading', 'paragraph', 'bullets', 'numbered', 'table']),
    text: z.string().optional().describe('For heading and paragraph. **bold** works; line breaks are kept.'),
    level: z.number().int().min(1).max(3).optional().describe('Heading size, 1 (largest) to 3.'),
    items: z.array(z.string()).optional().describe('For bullets and numbered.'),
    header: z.array(z.string()).optional().describe('Table header cells.'),
    rows: z.array(z.array(CELL)).optional().describe('Table body rows.'),
  }).strict()).min(1).optional().describe('For .docx and .pdf, top to bottom.'),
}).strict();

type Input = z.infer<typeof INPUT>;

// The documents each chat made, path → contents. Not the Read gate's registry: that one also holds files the chat only
// read (PDFs), which must never be replaced. Keyed by that registry so it lives and dies with the chat.
const madeByChat = new WeakMap<ToolContext['readRegistry'], Map<string, string>>();
function madeIn(ctx: Pick<ToolContext, 'readRegistry'>): Map<string, string> {
  let made = madeByChat.get(ctx.readRegistry);
  if (!made) madeByChat.set(ctx.readRegistry, (made = new Map()));
  return made;
}

// Characters Windows (and a file synced to one) cannot hold; ":" there silently writes a hidden stream instead.
// oxlint-disable-next-line no-control-regex
const BAD_NAME = /[<>:"|?*\u0000-\u001f]/;

const DESCRIPTION =
  'Make a real spreadsheet (.xlsx), Word document (.docx) or PDF (.pdf) from structured content. Use this, not a script '
  + 'or Write, whenever the user asks for one of these. Give `sheets` for .xlsx, `blocks` for .docx and .pdf. '
  + 'The finished file appears in the chat as a file card, so do not also send it with SendUserFile. '
  + 'It cannot change an existing document: to revise one you made, call again with the whole content. A file you did not '
  + 'make in this chat, or that was changed since, is never replaced; use a new name. '
  // Otherwise the model answers "add a chart" with a second copy that has none.
  + 'It cannot draw charts either. Asked for a chart, or a small change to a document you did not make, and with no '
  + 'other way to do it, say so and point to Insert > Chart (spreadsheet) or editing it in Office (Word) instead of '
  + 'making a stripped second copy.';

/** The bytes for this call, or a message the model can act on. */
async function render(args: Input, ext: string, ctx: ToolContext): Promise<Buffer> {
  if (ext === '.xlsx') {
    if (!args.sheets || args.blocks) throw new DocumentContentError('An .xlsx file takes `sheets` (not `blocks`).');
    return buildXlsx(args.sheets);
  }
  if (!args.blocks || args.sheets) throw new DocumentContentError(`A ${ext} file takes \`blocks\` (not \`sheets\`).`);
  if (ext === '.docx') return buildDocx(args.blocks);
  const printer = ctx.services?.documents;
  if (!printer) throw new DocumentContentError('PDFs cannot be made on this device. Offer a .docx instead.');
  const page = buildPrintHtml(args.blocks);
  return Buffer.from(await printer.htmlToPdf(page, ctx.signal));
}

/** Plain words for the failures a person can do something about. */
function saveFailure(err: unknown, name: string): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  const why = code === 'EPERM' && process.platform === 'win32' ? 'the file is open in another program, or you do not have permission to write there'
    : code === 'EACCES' || code === 'EPERM' ? 'you do not have permission to write there'
    : code === 'EROFS' ? 'that drive is read-only'
    : code === 'ENOSPC' || code === 'EDQUOT' ? 'the disk is full'
    : code === 'EBUSY' ? 'the file is open in another program'
    : code === 'EISDIR' ? 'there is already a folder with that name'
    : code === 'ENOTDIR' ? 'part of that path is a file, not a folder'
    : (err as Error)?.message ?? String(err);
  return `Could not save ${name}: ${why}. Nothing was changed. Tell the user, or try another folder.`;
}

/** Someone else's bytes are at the path now. */
const taken = () => Object.assign(new Error('the file changed'), { code: 'EEXIST' });

/** New files are created exclusively; a replaced one (`replacing` = its expected contents) is swapped in whole, so a
 *  failure never leaves half a file. */
async function save(abs: string, data: Buffer, replacing: string | null): Promise<void> {
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  if (replacing === null) {
    try {
      await fs.promises.writeFile(abs, data, { flag: 'wx' });
    } catch (err) {
      // EEXIST means the file there is someone else's; anything else may have left our own partial one.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') await removeQuietly(abs);
      throw err;
    }
    return;
  }
  const target = await fs.promises.realpath(abs);
  const temp = path.join(path.dirname(target), `.${tmpStem(path.basename(target))}.${randomUUID()}.tmp`);
  try {
    await fs.promises.writeFile(temp, data, { flag: 'wx' });
    // Printing takes a while: a hand edit saved meanwhile must survive.
    if (fingerprintOf(await fs.promises.readFile(target)) !== replacing) throw taken();
    await renameReplacing(temp, target);
  } catch (err) {
    await removeQuietly(temp);
    throw err;
  }
}

async function removeQuietly(file: string): Promise<void> {
  try {
    await fs.promises.rm(file, { force: true });
  } catch (err) {
    log('WARN', 'MakeDocument', 'could not remove a part-written file', { error: String(err) });
  }
}

/** Where the call saves and what is there now, or why it cannot: everything known before anything is written. */
async function target(args: Input, ctx: Pick<ToolContext, 'cwd' | 'readRegistry'>) {
  const fail = (text: string) => ({ fail: text });
  const ext = path.extname(args.file_path).toLowerCase();
  if (ext !== '.xlsx' && ext !== '.docx' && ext !== '.pdf') return fail('file_path must end in .xlsx, .docx or .pdf.');
  if (args.file_path.startsWith('~')) return fail('"~" is not expanded here; use an absolute path or a plain file name.');
  const abs = resolveP(args.file_path, ctx.cwd);
  if (BAD_NAME.test(path.basename(abs))) return fail('That file name has a character Windows cannot hold (< > : " | ? *). Use a different file name.');
  const canonical = canonicalize(args.file_path, ctx.cwd);
  const name = path.basename(abs);

  let old: Buffer | null = null;
  try {
    old = await fs.promises.readFile(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return fail(saveFailure(err, name));
  }
  // Only a document this chat made, unchanged since, may be replaced (a hand edit in the editor counts).
  const made = madeIn(ctx);
  const before = old ? fingerprintOf(old) : null;
  if (before !== null && before !== made.get(canonical)) {
    return fail(`MakeDocument rejected: ${args.file_path} already exists and was not made in this chat, or has been `
      + 'changed since. It was left as it is. For a new document, use a different file name (for example add "-2") and tell the user. '
      + 'If they asked for a chart or a change in this file, do not make a second copy without it: unless you can change the file another way, '
      + 'say you cannot and point to Insert > Chart (spreadsheet) or editing it in Office (Word).');
  }
  return { ext, abs, canonical, name, old, made, before };
}

async function make(args: Input, ctx: ToolContext): Promise<ToolResultPayload> {
  const fail = (text: string): ToolResultPayload => ({ text, isError: true });
  const at = await target(args, ctx);
  if ('fail' in at) return fail(at.fail!);
  const { ext, abs, canonical, name, old, made, before } = at;
  let data: Buffer;
  try {
    data = await render(args, ext, ctx);
  } catch (err) {
    if (err instanceof DocumentContentError) return fail(err.message);
    throw err;   // defineTool words it
  }
  if (ctx.signal.aborted) return fail('Canceled: the user interrupted this operation.');
  // As Write and Edit do (edit.ts keepBefore): the version being replaced can be put back.
  if (old) {
    await ctx.services?.fileVersions?.keep(abs, old, ctx.sessionId)
      .catch((e) => log('WARN', 'FileVersions', 'keeping a copy failed', { error: String(e) }));
  }
  try {
    await save(abs, data, before);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return fail(`${args.file_path} appeared or changed while this was being made. It was left as it is. Use a different file name.`);
    return fail(saveFailure(err, name));
  }
  // Deliberately not recorded for Write: its text would ruin a Word file or spreadsheet.
  made.set(canonical, fingerprintOf(data));
  return {
    text: `${old ? 'Replaced' : 'Created'} ${toPosix(abs)}. The user sees it as a file card in the chat.`
      + (old ? ' Say that you replaced the earlier version.' : ''),
  };
}

const MakeDocument = defineTool({
  name: 'MakeDocument',
  description: DESCRIPTION,
  shortDescription: 'Make a spreadsheet (.xlsx, give sheets), Word document (.docx) or PDF (give blocks).',
  inputSchema: INPUT,
  permissionSubject: (a) => a.file_path,
  moreHint: 'the result is a one-line confirmation',
  refuseBeforeAsking: async (args, ctx) => {
    const at = await target(args, ctx);
    return 'fail' in at ? at.fail! : null;
  },
  async execute(args, ctx) {
    return withPathLock(canonicalize(args.file_path, ctx.cwd), () => make(args, ctx));
  },
});

/** Attach or remove on a session's tool map (idempotent, run per build like syncMediaTools). */
export function syncDocumentTool(toolByName: Map<string, NativeTool>, wanted: boolean): void {
  if (!wanted) toolByName.delete(MakeDocument.name);
  else if (!toolByName.has(MakeDocument.name)) toolByName.set(MakeDocument.name, MakeDocument as NativeTool);
}
