import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { defineTool } from './registry';
import { canonicalize, resolveP } from './guards';
import { diffHunks, preserveFormat, keepBefore } from './edit';
import { fingerprintOf } from './file-fingerprint';
import { withPathLock } from './path-lock';
import { officeOverwriteRefusal } from '../office-text';
import type { ToolContext, ToolResultPayload } from './types';

// A full-file Write containing "// ... rest of code ..." would replace real code on disk.
// Deliberately NARROW (the line is only comment marker + ellipsis + "rest" phrase): a false
// positive blocks a legitimate write.
const COMMENT_MARKER = /^(?:\/\/|#|\/\*+|\*|--|<!--|;|%|"""|''')\s*/;
const COMMENT_CLOSE = /\s*(?:\*+\/|-->|"""|''')$/;
const ELLIPSIS = /^(?:\.\.\.|…)\s*/;
const TRAILING_ELLIPSIS = /\s*(?:\.\.\.|…)$/;
// Few words around a tell-tale keyword, so a real sentence cannot match.
const OMISSION_PHRASE = /^(?:[\w'’-]+\s+){0,3}(?:rest of|existing (?:code|content|implementation|logic)|unchanged|remaining|omitted)(?:\s+[\w'’-]+){0,4}$/i;

/** The first placeholder line in `content`, or null. Exported for tests. */
function detectOmissionPlaceholder(content: string): { line: number; text: string } | null {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].replace(/\r$/, '');
    let s = text.trim();
    if (s.length > 80) continue;
    const marker = COMMENT_MARKER.exec(s);
    const hasMarker = marker !== null;
    if (marker) s = s.slice(marker[0].length);
    s = s.replace(COMMENT_CLOSE, '');
    const leading = ELLIPSIS.test(s);
    if (leading) s = s.replace(ELLIPSIS, '');
    const trailing = TRAILING_ELLIPSIS.test(s);
    if (trailing) s = s.replace(TRAILING_ELLIPSIS, '');
    if (!leading && !trailing) continue;                 // an ellipsis is required
    if (!hasMarker && !(leading && trailing)) continue;  // no marker → needs "... phrase ..."
    if (OMISSION_PHRASE.test(s.trim())) return { line: i + 1, text: text.trim() };
  }
  return null;
}

// Hoisted so writeLocked can be typed from it.
const WRITE_INPUT = z.object({ file_path: z.string(), content: z.string() }).strict();

export const WriteTool = defineTool({
  name: 'Write',
  // Mirrors Edit's description: same gate.
  description:
    'Create a new file or fully overwrite an existing one. Overwriting requires that the file '
    + 'have been Read or Written by you in this session, and not have changed on disk since — '
    + 'those tools record the file\'s contents, which is what detects a stale overwrite. '
    + 'Creating a file that does not exist yet needs no prior Read. '
    + 'Always write the complete file — a placeholder like "// ... rest of code ..." is refused; '
    + 'use Edit to change part of an existing file.',
  // For small local models.
  shortDescription: 'Create a new file or completely overwrite an existing one with new content.',
  inputSchema: WRITE_INPUT,
  permissionSubject: (a) => a.file_path,
  refuseBeforeAsking: async (a, ctx) => {
    const office = await officeRefusal(a.file_path, ctx.cwd);
    if (office || ctx.readRegistry.has(canonicalize(a.file_path, ctx.cwd))) return office;
    const exists = await fs.promises.access(resolveP(a.file_path, ctx.cwd)).then(() => true, () => false);
    return exists ? unreadWrite(a.file_path) : null;
  },
  async execute(args, ctx) {
    // Parallel Writes of ONE file must queue (path-lock.ts).
    return withPathLock(canonicalize(args.file_path, ctx.cwd), () => writeLocked(args, ctx));
  },
});

function unreadWrite(filePath: string): string {
  // The registry resets on resume, so name resume as a cause (as Edit does).
  return `Write rejected: ${filePath} already exists and you have not Read it in this session `
    + '(this also happens after a session resume — earlier reads are forgotten), '
    + 'so you would be replacing content you have not seen. Read it first (a cat/grep does not count '
    + '— the Read tool records the file\'s contents, which is what detects a later change), '
    + 'then retry.';
}

async function officeRefusal(filePath: string, cwd: string): Promise<string | null> {
  const office = await officeOverwriteRefusal(resolveP(filePath, cwd));
  return office ? `Write rejected: ${filePath} ${office}` : null;
}

async function writeLocked(args: z.infer<typeof WRITE_INPUT>, ctx: ToolContext): Promise<ToolResultPayload> {
    const abs = resolveP(args.file_path, ctx.cwd);
    const canonical = canonicalize(args.file_path, ctx.cwd);
    const exists = await fs.promises.access(abs).then(() => true, () => false);
    const office = await officeRefusal(args.file_path, ctx.cwd);
    if (office) return { text: office, isError: true };
    const readFingerprint = ctx.readRegistry.get(canonical);
    if (exists && readFingerprint === undefined) return { text: unreadWrite(args.file_path), isError: true };
    // Same freshness check as Edit, by content fingerprint, not mtime (file-fingerprint.ts):
    // having Read the file once is not enough if it changed since.
    const oldBuf = exists ? await fs.promises.readFile(abs) : null;
    if (oldBuf && fingerprintOf(oldBuf) !== readFingerprint) {
      return {
        text: `Write rejected: ${args.file_path} changed on disk since you last Read or Wrote it `
          + '(its contents no longer match what you read), so you would be overwriting changes you have '
          + 'not seen. Read it again, then retry.',
        isError: true,
      };
    }
    // Refuse a placeholder before touching disk, quoting the offending line.
    const placeholder = detectOmissionPlaceholder(args.content);
    if (placeholder) {
      return {
        text: `Write rejected: content contains an omission placeholder on line ${placeholder.line}: `
          + `"${placeholder.text}". Writing this would replace the real content with that comment. `
          + 'Write the complete file, or use Edit to change just the part that differs.',
        isError: true,
      };
    }
    // As in Edit: a lenient decode of a legacy encoding would write every unreadable byte back as U+FFFD, for good.
    let old = '';
    if (oldBuf) {
      try { old = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(oldBuf); }
      catch {
        return {
          text: `Write rejected: ${args.file_path} is not valid UTF-8 text (it looks like UTF-16, Latin-1, Windows-1252 or another encoding), `
            + 'so overwriting it would destroy its special characters. The file was left unchanged. Write a new file under another name, '
            + 'or change it with a shell command that keeps its encoding.',
          isError: true,
        };
      }
    }
    // An existing file keeps its line endings and BOM.
    const final = exists ? preserveFormat(old, args.content) : args.content;
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    if (oldBuf) await keepBefore(ctx, abs, oldBuf, final);
    await fs.promises.writeFile(abs, final);
    ctx.readRegistry.set(canonical, fingerprintOf(final));
    // Diff in LF/no-BOM space so CRLF files do not show whole-file churn.
    const lf = (s: string) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s).replace(/\r\n/g, '\n');
    return {
      // Tell the model this Write satisfied the read gate; it cannot learn that otherwise.
      text: `${exists ? 'Overwrote' : 'Created'} ${args.file_path} (${args.content.length} chars). `
        + 'This counts as having Read it — you can Edit it now without reading it first.',
      structuredPatch: await diffHunks(lf(old), lf(args.content), args.file_path, undefined, ctx.signal),
    };
}
